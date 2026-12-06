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
    expect(again).toMatchObject({ stored: 0, newIssues: [], regressed: [] });
    const { items } = await ctx.s.issues.list({ organizationId: org, projectId: project, sort: 'events', limit: 10 });
    expect(items.map((i) => [i.fingerprint, i.timesSeen])).toEqual([['a', 2], ['b', 1]]);
    const a = items[0]!;
    expect((await ctx.s.issues.events({ organizationId: org, projectId: project }, a.id, undefined, 10)).items).toHaveLength(2);
    const stats = await ctx.s.issues.stats({ organizationId: org, projectId: project }, a.id, new Date(now - 3_600_000));
    expect(stats).toMatchObject({ users: 1, releases: [{ release: '1.0.0', count: 2 }], environments: [{ environment: 'prod', count: 2 }] });
    expect(await ctx.s.issues.countSince(org, new Date(now - 60_000))).toBe(3);
  });

  const scope = () => ({ organizationId: org, projectId: project });
  const withRelease = (g: GroupedErrorEvent, release: string | null): GroupedErrorEvent => ({ ...g, event: { ...g.event, release } });
  const issueOf = async (fingerprint: string) =>
    (await ctx.s.issues.list({ ...scope(), sort: 'last_seen', limit: 100, status: undefined })).items.find((i) => i.fingerprint === fingerprint)
    ?? (await ctx.s.issues.list({ ...scope(), sort: 'last_seen', limit: 100, status: 'resolved' })).items.find((i) => i.fingerprint === fingerprint)!;

  it('resolved in the next release: reopens only in a release the error was not seen in (ADR 0043)', async () => {
    const now = Date.now();
    await ctx.s.issues.record([withRelease(occurrence('nr', now - 60_000), '1.0'), withRelease(occurrence('nr', now - 50_000), '1.1')]);
    const id = (await issueOf('nr')).id;
    expect((await ctx.s.issues.releasesOf(scope(), id)).sort()).toEqual(['1.0', '1.1']);
    const resolved = await ctx.s.issues.update(scope(), id, null, { status: 'resolved', resolvedReleases: ['1.0', '1.1'] });
    expect(resolved).toMatchObject({ status: 'resolved', resolvedReleases: ['1.0', '1.1'] });
    // Old releases still running, and events without a release, do not reopen it.
    const old = await ctx.s.issues.record([withRelease(occurrence('nr', now + 1000), '1.0'), withRelease(occurrence('nr', now + 2000), null)]);
    expect(old.regressed).toEqual([]);
    expect((await ctx.s.issues.get(scope(), id))!.status).toBe('resolved');
    // A release it was not seen in does.
    const fresh = await ctx.s.issues.record([withRelease(occurrence('nr', now + 3000), '1.2')]);
    expect(fresh.regressed).toEqual([id]);
    expect(await ctx.s.issues.get(scope(), id)).toMatchObject({ status: 'unresolved', resolvedReleases: null, timesSeen: 5 });
    expect((await ctx.s.issues.activity(scope(), id)).at(-1)).toMatchObject({ kind: 'regressed', data: { release: '1.2' } });
    // A plain resolve reopens on any newer event, whatever its release.
    await ctx.s.issues.update(scope(), id, null, { status: 'resolved' });
    expect((await ctx.s.issues.record([withRelease(occurrence('nr', now + 4000), '1.0')])).regressed).toEqual([id]);
  });

  it('ignored for a number of events or until a time, then reopened (ADR 0043)', async () => {
    const now = Date.now();
    await ctx.s.issues.record([occurrence('ign', now - 60_000)]);
    const id = (await issueOf('ign')).id;
    expect(await ctx.s.issues.update(scope(), id, null, { status: 'ignored', ignoreForEvents: 3 })).toMatchObject({ status: 'ignored', ignoreUntilTimesSeen: 4 });
    expect((await ctx.s.issues.record([occurrence('ign', now + 1000), occurrence('ign', now + 2000)])).regressed).toEqual([]);
    expect((await ctx.s.issues.get(scope(), id))!.status).toBe('ignored');
    expect((await ctx.s.issues.record([occurrence('ign', now + 3000)])).regressed).toEqual([id]);
    expect(await ctx.s.issues.get(scope(), id)).toMatchObject({ status: 'unresolved', ignoreUntilTimesSeen: null });
    expect((await ctx.s.issues.activity(scope(), id)).at(-1)).toMatchObject({ kind: 'unignored', data: { reason: 'count', count: 4 } });

    const until = new Date(now + 60_000);
    expect(await ctx.s.issues.update(scope(), id, null, { status: 'ignored', ignoreUntil: until })).toMatchObject({ status: 'ignored', ignoreUntil: until.toISOString() });
    expect((await ctx.s.issues.record([occurrence('ign', now + 30_000)])).regressed).toEqual([]);
    expect((await ctx.s.issues.record([occurrence('ign', now + 61_000)])).regressed).toEqual([id]);
    expect((await ctx.s.issues.activity(scope(), id)).at(-1)).toMatchObject({ kind: 'unignored', data: { reason: 'time' } });
    // Ignored forever: never reopened by events.
    await ctx.s.issues.update(scope(), id, null, { status: 'ignored' });
    expect((await ctx.s.issues.record([occurrence('ign', now + 120_000)])).regressed).toEqual([]);
  });

  it('merges issues: counts, events and new occurrences go to the target (ADR 0043)', async () => {
    const now = Date.now();
    await ctx.s.issues.record([occurrence('m-a', now - 50_000), occurrence('m-a', now - 40_000)]);
    await ctx.s.issues.record([withRelease(occurrence('m-b', now - 90_000), '0.9'), occurrence('m-b', now - 30_000), occurrence('m-b', now - 20_000)]);
    await ctx.s.issues.record([occurrence('m-c', now - 10_000)]);
    const [a, b, c] = [await issueOf('m-a'), await issueOf('m-b'), await issueOf('m-c')];
    // c was merged into b earlier; merging b into a moves c along.
    expect(await ctx.s.issues.merge(scope(), b.id, [c.id], null)).toMatchObject({ timesSeen: 4 });
    const merged = await ctx.s.issues.merge(scope(), a.id, [b.id], null);
    expect(merged).toMatchObject({ id: a.id, timesSeen: 6, firstSeen: new Date(now - 90_000).toISOString(), firstRelease: '0.9' });
    expect(await ctx.s.issues.get(scope(), b.id)).toMatchObject({ status: 'merged', mergedInto: a.id });
    expect(await ctx.s.issues.get(scope(), c.id)).toMatchObject({ status: 'merged', mergedInto: a.id });
    const listed = (await ctx.s.issues.list({ ...scope(), sort: 'last_seen', limit: 100 })).items.map((i) => i.id);
    expect(listed).toContain(a.id);
    expect(listed).not.toContain(b.id);
    expect((await ctx.s.issues.events(scope(), a.id, undefined, 100)).items).toHaveLength(6);
    // Hourly buckets: start well before the oldest event, which may sit in the previous hour.
    const stats = await ctx.s.issues.stats(scope(), a.id, new Date(now - 3 * 3_600_000));
    expect(stats.series.reduce((n, p) => n + p.count, 0)).toBe(6);
    expect(stats.releases.map((r) => r.release).sort()).toEqual(['0.9', '1.0.0']);
    // New occurrences of a merged fingerprint are counted on the target.
    const later = await ctx.s.issues.record([occurrence('m-c', now + 1000)]);
    expect(later.issueIds.get(`${project}|m-c`)).toBe(a.id);
    expect((await ctx.s.issues.get(scope(), a.id))!.timesSeen).toBe(7);
    expect((await ctx.s.issues.events(scope(), a.id, undefined, 100)).items).toHaveLength(7);
    expect((await ctx.s.issues.activity(scope(), a.id)).at(-1)).toMatchObject({ kind: 'merged', data: { issues: [{ id: b.id }] } });
    // A merged issue cannot be changed or merged again.
    expect(await ctx.s.issues.update(scope(), b.id, null, { status: 'resolved' })).toBeNull();
    expect(await ctx.s.issues.merge(scope(), a.id, [b.id], null)).toBeNull();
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
