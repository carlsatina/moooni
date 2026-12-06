import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { ChIssueStore, PgIssueStore, type ClickHouseClient, type GroupedErrorEvent } from '@moooni/telemetry-storage';
import { createCtx, type Ctx } from './helpers.ts';

/**
 * IssueStore idempotency on both engines; with ClickHouse also the split write (issue transaction in PostgreSQL, then
 * occurrences in ClickHouse) when the ClickHouse write fails and the job is retried.
 */
let ctx: Ctx;
let org: string;
let project: string;

const occurrence = (fingerprint: string, at: number): GroupedErrorEvent => ({
  event: {
    eventId: randomUUID(), eventType: 'ERROR', organizationId: org, projectId: project, applicationId: null, ts: at, receivedAt: Date.now(),
    severity: 17, service: 'api', environment: 'prod', release: '1.0.0', hostId: null, containerId: null, sessionId: null, requestId: null,
    traceId: null, spanId: null, attributes: {}, data: { exception: { type: 'TypeError', value: 'x' } },
  } as unknown as NormalizedEvent,
  fingerprint, title: `TypeError: ${fingerprint}`, culprit: null, exceptionType: 'TypeError', level: 'error', grouping: 'stack', userId: 'u1',
});

beforeAll(async () => {
  ctx = await createCtx();
  await ctx.reset();
  // Issues reference real projects (foreign keys on the PostgreSQL side): create an organization and project.
  const o = await ctx.s.prisma.organization.create({ data: { name: 'Issue contract', slug: `ic-${randomUUID().slice(0, 8)}` } });
  const p = await ctx.s.prisma.project.create({ data: { organizationId: o.id, name: 'P', slug: 'p' } });
  org = o.id;
  project = p.id;
});
afterAll(() => ctx.close());

describe('IssueStore contract', () => {
  it('counts each occurrence once, however often it is recorded', async () => {
    const now = Date.now();
    const batch = [occurrence('a', now - 3000), occurrence('a', now - 2000), occurrence('b', now - 1000)];
    const first = await ctx.s.issues.record(batch);
    expect(first.stored).toBe(3);
    expect(first.newIssues).toHaveLength(2);
    const again = await ctx.s.issues.record([...batch, batch[0]!]);
    expect(again).toEqual({ stored: 0, newIssues: [], regressed: [] });
    const { items } = await ctx.s.issues.list({ organizationId: org, projectId: project, sort: 'events', limit: 10 });
    expect(items.map((i) => [i.fingerprint, i.timesSeen])).toEqual([['a', 2], ['b', 1]]);
    const a = items[0]!;
    expect((await ctx.s.issues.events({ organizationId: org, projectId: project }, a.id, undefined, 10)).items).toHaveLength(2);
    const stats = await ctx.s.issues.stats({ organizationId: org, projectId: project }, a.id, new Date(now - 3_600_000));
    expect(stats).toMatchObject({ users: 1, releases: [{ release: '1.0.0', count: 2 }], environments: [{ environment: 'prod', count: 2 }] });
    expect(await ctx.s.issues.countSince(org, new Date(now - 60_000))).toBe(3);
  });

  it('counts an event id seen again under another timestamp once (OTLP exception as span event and log, ADR 0041)', async () => {
    const now = Date.now();
    const span = occurrence('otel', now - 5000);
    const log = { ...span, event: { ...span.event, ts: now - 4990 } }; // same exception, logged 10 ms later
    const first = await ctx.s.issues.record([span]);
    expect(first.stored).toBe(1);
    expect((await ctx.s.issues.record([log])).stored).toBe(0); // in a later batch
    const again = occurrence('otel', now - 3000);
    const late = { ...again, event: { ...again.event, ts: now - 2000 } };
    expect((await ctx.s.issues.record([again, late])).stored).toBe(1); // in the same batch
    const { items } = await ctx.s.issues.list({ organizationId: org, projectId: project, sort: 'events', limit: 10 });
    const issue = items.find((i) => i.fingerprint === 'otel')!;
    expect(issue.timesSeen).toBe(2);
    expect((await ctx.s.issues.events({ organizationId: org, projectId: project }, issue.id, undefined, 10)).items).toHaveLength(2);
  });

  it.runIf(process.env.TEST_STORAGE_DRIVER === 'clickhouse')('ClickHouse: a retry after a failed occurrence write fills it in without recounting', async () => {
    const real = ctx.s.clickhouse!;
    let failNext = true;
    // Same client, but the next insert fails (ClickHouse down after the PostgreSQL transaction committed).
    const flaky = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'insert')
          return async (...args: Parameters<ClickHouseClient['insert']>) => {
            if (failNext) {
              failNext = false;
              throw new Error('clickhouse unavailable');
            }
            return target.insert(...args);
          };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const store = new ChIssueStore(flaky, new PgIssueStore(ctx.s.pool, { events: 'claims' }));
    const batch = [occurrence('c', Date.now() - 500)];
    await expect(store.record(batch)).rejects.toThrow('clickhouse unavailable');
    const retry = await store.record(batch); // the queue retries the job
    expect(retry.stored).toBe(0); // already counted by the first attempt
    const { items } = await store.list({ organizationId: org, projectId: project, sort: 'events', limit: 10 });
    const c = items.find((i) => i.fingerprint === 'c')!;
    expect(c.timesSeen).toBe(1);
    const events = await store.events({ organizationId: org, projectId: project }, c.id, undefined, 10);
    expect(events.items.map((e) => e.eventId)).toEqual([batch[0]!.event.eventId]);
  });
});
