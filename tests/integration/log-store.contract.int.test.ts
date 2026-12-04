import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { createCtx, type Ctx } from './helpers.ts';

/** LogStore behaviour shared by both engines (run with TEST_STORAGE_DRIVER=clickhouse too). */
let ctx: Ctx;
const org = randomUUID();
const project = randomUUID();
beforeAll(async () => {
  ctx = await createCtx();
  await ctx.reset();
});
afterAll(() => ctx.close());

const logs = (n: number, t0 = Date.now() - 60_000): NormalizedEvent[] =>
  Array.from({ length: n }, (_, i) => ({
    eventId: randomUUID(), eventType: 'LOG', organizationId: org, projectId: project, applicationId: null, ts: t0 + i, receivedAt: Date.now(),
    severity: 3, service: 'api', environment: null, release: null, hostId: null, containerId: null, sessionId: null, requestId: null, traceId: null,
    spanId: null, attributes: {}, data: { message: `line ${i}` },
  }) as unknown as NormalizedEvent);

describe('LogStore contract', () => {
  it('writes large batches in one call, idempotently', async () => {
    // Production workers write up to 10 000 events at once (ADR 0022); ClickHouse's id lookup must not exceed the
    // HTTP parameter limit (it failed with "Field value too long" before it was chunked).
    const batch = logs(12_000);
    expect(await ctx.s.logs.insert(batch)).toBe(12_000);
    expect(await ctx.s.logs.insert(batch)).toBe(0); // retried batch
    const mixed = [...batch.slice(0, 3000), ...logs(3000, Date.now() - 30_000)];
    expect(await ctx.s.logs.insert(mixed)).toBe(3000); // only the new half
    const scope = { organizationId: org, projectId: project, from: new Date(Date.now() - 3_600_000), to: new Date() };
    expect(await ctx.s.logs.count(scope)).toBe(15_000);
  });
});
