import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgQueue, QUEUE_MIGRATIONS, RedisQueue, type TelemetryQueue } from '@moooni/queue';
import { runSqlMigrations } from '@moooni/shared';
import type { Lane, NormalizedEvent } from '@moooni/telemetry-schema';

/**
 * One contract for every TelemetryQueue implementation (ADR 0003 / 0018). The Redis suite runs when TEST_REDIS_URL
 * is set (CI and `pnpm test` with the dev compose Redis).
 */
const ev = (n: number): NormalizedEvent[] =>
  Array.from({ length: n }, () => ({
    eventId: randomUUID(), eventType: 'LOG', organizationId: randomUUID(), projectId: randomUUID(), applicationId: null, ts: Date.now(),
    receivedAt: Date.now(), severity: 9, service: null, environment: null, release: null, hostId: null, containerId: null, sessionId: null,
    requestId: null, traceId: null, spanId: null, attributes: {}, data: { message: 'x' },
  }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Driver {
  name: string;
  make(maxPendingEvents: number): Promise<TelemetryQueue>;
  close(): Promise<void>;
}

const drivers: Driver[] = [];
let pool: pg.Pool | undefined;
let redis: Redis | undefined;
drivers.push({
  name: 'postgres',
  async make(max) {
    pool ??= new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 });
    await runSqlMigrations(pool, 'queue', QUEUE_MIGRATIONS);
    await pool.query('TRUNCATE ingest.queue, ingest.dead_letter');
    return new PgQueue(pool, { maxPendingEvents: max, depthRefreshMs: 0 });
  },
  async close() {
    await pool?.end();
  },
});
if (process.env.TEST_REDIS_URL)
  drivers.push({
    name: 'redis',
    async make(max) {
      redis ??= new Redis(process.env.TEST_REDIS_URL!);
      return new RedisQueue(redis, { maxPendingEvents: max, prefix: `test:${randomUUID()}:` });
    },
    async close() {
      await redis?.quit();
    },
  });

describe.each(drivers)('TelemetryQueue contract: $name', (d) => {
  let q: TelemetryQueue;
  const fresh = async (max = 10_000) => (q = await d.make(max));
  beforeAll(() => fresh());
  afterAll(() => d.close());

  it('leases jobs once, highest-priority lane first, and removes them on ack', async () => {
    await fresh();
    await q.enqueue('telemetry', 2 as Lane, ev(3));
    await q.enqueue('telemetry', 1 as Lane, ev(2));
    await q.enqueue('telemetry', 0 as Lane, ev(1));
    expect(await q.stats()).toMatchObject({ pendingJobs: 3, pendingEvents: 6, deadLetterJobs: 0 });
    const jobs = await q.lease(10);
    expect(jobs.map((j) => [j.lane, j.events.length, j.attempts])).toEqual([[0, 1, 1], [1, 2, 1], [2, 3, 1]]);
    expect(jobs[0]!.events[0]).toMatchObject({ eventType: 'LOG', data: { message: 'x' } });
    expect(Date.now() - jobs[0]!.enqueuedAt).toBeLessThan(10_000);
    expect(await q.lease(10)).toEqual([]); // leased jobs are invisible
    await q.ack(jobs.map((j) => j.id));
    expect(await q.stats()).toMatchObject({ pendingJobs: 0, pendingEvents: 0, oldestPendingAgeMs: null });
  });

  it('hands a job out again when its lease expires (worker crash)', async () => {
    await fresh();
    await q.enqueue('telemetry', 1 as Lane, ev(1));
    const [a] = await q.lease(1, 100);
    expect(await q.lease(1, 100)).toEqual([]);
    await sleep(150);
    const [b] = await q.lease(1, 100);
    expect(b).toMatchObject({ id: a!.id, attempts: 2 });
    await q.ack([b!.id]);
  });

  it('extends a lease that is still held, so a slow worker keeps its job', async () => {
    await fresh();
    await q.enqueue('telemetry', 1 as Lane, ev(1));
    // Generous margins: each renewal leaves 350 ms of slack, so a slow CI runner can't let the lease lapse.
    const [a] = await q.lease(1, 600);
    for (let i = 0; i < 3; i++) {
      await sleep(250);
      expect(await q.extend([a!], 600)).toEqual([a!.id]);
    }
    expect(await q.lease(1, 600)).toEqual([]); // 750 ms later, past the first lease: still hidden
    await q.ack([a!.id]);
    expect(await q.extend([a!], 600)).toEqual([]); // acked: nothing to extend, nothing comes back
    await sleep(650);
    expect(await q.lease(1, 600)).toEqual([]);
  });

  it('does not extend a lease another worker has taken over, and extends an expired one nobody took', async () => {
    await fresh();
    await q.enqueue('telemetry', 1 as Lane, ev(1));
    await q.enqueue('telemetry', 1 as Lane, ev(1));
    const [a, b] = await q.lease(2, 100);
    await sleep(150); // both leases expired
    const [a2] = await q.lease(1, 1000); // another worker re-leases the first one
    expect(a2).toMatchObject({ id: a!.id, attempts: 2 });
    expect(await q.extend([a!, b!], 1000)).toEqual([b!.id]); // the second one was still ours
    expect(await q.lease(2, 1000)).toEqual([]); // neither job is handed out
    await q.ack([a!.id, b!.id]);
  });

  it('never gives the same job to concurrent workers', async () => {
    await fresh();
    for (let i = 0; i < 50; i++) await q.enqueue('telemetry', 1 as Lane, ev(1));
    const got = (await Promise.all(Array.from({ length: 5 }, () => q.lease(20)))).flat();
    expect(got).toHaveLength(50);
    expect(new Set(got.map((j) => j.id)).size).toBe(50);
    await q.ack(got.map((j) => j.id));
  });

  it('retries with backoff, then dead-letters after the last attempt', async () => {
    await fresh();
    await q.enqueue('telemetry', 1 as Lane, ev(4));
    let [job] = await q.lease(1);
    expect(await q.fail(job!, 'db down', 2)).toBe('retry');
    // Backoff for attempt 1 is at most 1 s.
    for (let i = 0; i < 30 && !(job = (await q.lease(1))[0]); i++) await sleep(50);
    expect(job).toMatchObject({ attempts: 2 });
    expect(await q.fail(job!, 'db still down', 2)).toBe('dead');
    expect(await q.stats()).toMatchObject({ pendingJobs: 0, pendingEvents: 0, deadLetterJobs: 1 });
    expect(await q.lease(1)).toEqual([]);
  });

  it('refuses batches beyond the depth limit, with headroom for the high-priority lane', async () => {
    await fresh(10);
    expect(await q.enqueue('telemetry', 1 as Lane, ev(8))).toEqual({ ok: true });
    expect(await q.enqueue('telemetry', 2 as Lane, ev(3))).toEqual({ ok: false, retryAfterSec: 5 });
    expect((await q.enqueue('telemetry', 0 as Lane, ev(3))).ok).toBe(true); // 11 ≤ 12
    const s = await q.stats();
    expect(s).toMatchObject({ pendingJobs: 2, pendingEvents: 11 });
    expect(s.oldestPendingAgeMs).toBeGreaterThanOrEqual(0);
    const jobs = await q.lease(10);
    await q.ack(jobs.map((j) => j.id));
    expect((await q.enqueue('telemetry', 2 as Lane, ev(3))).ok).toBe(true); // capacity is released by ack
  });
});
