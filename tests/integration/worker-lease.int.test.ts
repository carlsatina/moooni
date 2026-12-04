import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@moooni/shared';
import { MetricsBuffer, type LogStore } from '@moooni/telemetry-storage';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { TelemetryWorker } from '@moooni/worker';
import { createCtx, type Ctx } from './helpers.ts';

/** A write that outlasts the visibility timeout keeps its jobs: no second worker writes them meanwhile. */
let ctx: Ctx;
beforeAll(async () => {
  ctx = await createCtx();
  await ctx.reset();
});
afterAll(() => ctx.close());

const logs = (n: number): NormalizedEvent[] =>
  Array.from({ length: n }, () => ({
    eventId: randomUUID(), eventType: 'LOG', organizationId: randomUUID(), projectId: randomUUID(), applicationId: null, ts: Date.now() - 1000,
    receivedAt: Date.now(), severity: 9, service: 'api', environment: null, release: null, hostId: null, containerId: null, sessionId: null,
    requestId: null, traceId: null, spanId: null, attributes: {}, data: { message: 'slow' },
  }) as unknown as NormalizedEvent);

function worker(writes: number[], delayMs: number) {
  const slow: LogStore = Object.assign(Object.create(ctx.s.logs), {
    insert: async (events: NormalizedEvent[]) => {
      writes.push(events.length);
      await new Promise((r) => setTimeout(r, delayMs));
      return ctx.s.logs.insert(events);
    },
  });
  return new TelemetryWorker({
    queue: ctx.s.queue, logs: slow, analytics: ctx.s.analytics, errors: undefined as never, infra: undefined as never,
    metrics: new MetricsBuffer(ctx.s.platformMetrics), logger: createLogger('test', 'silent'),
    batchJobs: 10, visibilityTimeoutMs: 300, pollIntervalMs: 20, maxAttempts: 3, concurrency: 1,
  });
}

describe('worker lease extension', () => {
  it('keeps the lease alive during a write four times longer than the visibility timeout', async () => {
    const writes: number[] = [];
    await ctx.s.queue.enqueue('telemetry', 1, logs(3));
    await ctx.s.queue.enqueue('telemetry', 1, logs(2));
    const run = worker(writes, 1200).runOnce();
    const other: number[] = [];
    // A second worker polls throughout the write; it must never get the jobs.
    const second = worker(other, 0);
    for (let t = 0; t < 1300; t += 100) {
      expect(await second.runOnce()).toBe(0);
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await run).toBe(2);
    expect(writes).toEqual([5]);
    expect(other).toEqual([]);
    expect((await ctx.s.queue.stats()).pendingJobs).toBe(0); // acked
  });
});
