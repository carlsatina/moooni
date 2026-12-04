import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@moooni/shared';
import { MetricsBuffer, type LogStore } from '@moooni/telemetry-storage';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { TelemetryWorker } from '@moooni/worker';
import { createCtx, type Ctx } from './helpers.ts';

/** Worker linger (ADR 0022): a short queue is collected into one larger write instead of many small ones. */
let ctx: Ctx;
beforeAll(async () => {
  ctx = await createCtx();
  await ctx.reset();
});
afterAll(() => ctx.close());

const org = randomUUID();
const project = randomUUID();
const logs = (n: number): NormalizedEvent[] =>
  Array.from({ length: n }, () => ({
    eventId: randomUUID(), eventType: 'LOG', organizationId: org, projectId: project, applicationId: null, ts: Date.now() - 1000, receivedAt: Date.now(),
    severity: 3, service: 'api', environment: null, release: null, hostId: null, containerId: null, sessionId: null, requestId: null, traceId: null,
    spanId: null, attributes: {}, data: { message: 'hello' },
  }) as unknown as NormalizedEvent);

function worker(lingerMs: number, writes: number[]) {
  // Same log store, counting the writes it receives.
  const counting: LogStore = Object.assign(Object.create(ctx.s.logs), {
    insert: (events: NormalizedEvent[]) => (writes.push(events.length), ctx.s.logs.insert(events)),
  });
  return new TelemetryWorker({
    queue: ctx.s.queue, logs: counting, analytics: ctx.s.analytics, errors: undefined as never, infra: undefined as never,
    metrics: new MetricsBuffer(ctx.s.platformMetrics), logger: createLogger('test', 'silent'),
    batchJobs: 10, lingerMs, pollIntervalMs: 50, maxAttempts: 2, concurrency: 1,
  });
}

describe('worker batching', () => {
  it('lingers to fill a write when the queue is short', async () => {
    const writes: number[] = [];
    await ctx.s.queue.enqueue('telemetry', 1, logs(5));
    const run = worker(400, writes).runOnce();
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 60));
      await ctx.s.queue.enqueue('telemetry', 1, logs(5)); // arrives while the worker lingers
    }
    expect(await run).toBe(4); // jobs
    expect(writes).toEqual([20]); // one write
  });

  it('writes at once when the batch is full, and without linger', async () => {
    const writes: number[] = [];
    for (let i = 0; i < 10; i++) await ctx.s.queue.enqueue('telemetry', 1, logs(2));
    const t = Date.now();
    expect(await worker(5000, writes).runOnce()).toBe(10);
    expect(Date.now() - t).toBeLessThan(2000); // full batch: no waiting
    await ctx.s.queue.enqueue('telemetry', 1, logs(3));
    expect(await worker(0, writes).runOnce()).toBe(1);
    expect(writes).toEqual([20, 3]);
  });
});
