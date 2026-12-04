import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { LocalRateLimiter, RedisRateLimiter } from '@moooni/queue';

/** Ingestion quotas: process-local buckets, and buckets shared in Redis by every ingestion replica. */
const url = process.env.TEST_REDIS_URL;
const clients: Redis[] = [];
afterAll(async () => {
  for (const c of clients) c.disconnect();
});
const client = (u = url!, down = false) => {
  const c = new Redis(u, { maxRetriesPerRequest: 1, ...(down ? { retryStrategy: () => null, enableOfflineQueue: false } : {}) });
  c.on('error', () => {});
  clients.push(c);
  return c;
};

describe('rate limiter', () => {
  it('local: bounded burst, then waits', async () => {
    const l = new LocalRateLimiter();
    expect(await l.take('k', 15, 10)).toBe(0); // burst 20
    expect(await l.take('k', 10, 10)).toBe(1);
  });

  it.runIf(!!url)('Redis: replicas share one budget per key', async () => {
    const prefix = `t-${randomUUID()}:`;
    const a = new RedisRateLimiter(client(), prefix); // ingestion replica 1
    const b = new RedisRateLimiter(client(), prefix); // ingestion replica 2
    expect(await a.take('key1', 120, 100)).toBe(0); // burst 200
    expect(await b.take('key1', 70, 100)).toBe(0);
    expect(await b.take('key1', 50, 100)).toBe(1); // the other replica already used the budget
    expect(await a.take('key2', 150, 100)).toBe(0); // keys are independent
    await new Promise((r) => setTimeout(r, 600)); // refills at 100/s
    expect(await a.take('key1', 50, 100)).toBe(0);
    const ttl = await clients[0]!.pttl(`${prefix}rl:key1`);
    expect(ttl).toBeGreaterThan(0); // idle buckets expire
    expect(ttl).toBeLessThanOrEqual(3000);
  });

  it.runIf(!!url)('Redis unavailable: falls back to process-local buckets', async () => {
    const dead = new RedisRateLimiter(client('redis://127.0.0.1:1', true), 'x:');
    expect(await dead.take('k', 10, 10)).toBe(0);
    expect(await dead.take('k', 20, 10)).toBe(1);
  });
});
