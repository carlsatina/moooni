import type { Redis } from 'ioredis';
import { TokenBuckets, type Logger } from '@moooni/shared';

/** Per-credential ingestion quota (token bucket). Returns 0 when allowed, else the seconds to wait. */
export interface RateLimiter {
  take(id: string, cost: number, ratePerSec: number, burst?: number): Promise<number>;
}

/** Process-local buckets: exact for one ingestion process, N× the limit with N replicas. */
export class LocalRateLimiter implements RateLimiter {
  readonly #b = new TokenBuckets();
  async take(id: string, cost: number, ratePerSec: number, burst = ratePerSec * 2): Promise<number> {
    return this.#b.take(id, cost, ratePerSec, burst);
  }
}

// KEYS: bucket. ARGV: rate per second, burst, cost. Redis' clock, so replicas agree on time.
const TAKE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local rate, burst, cost = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'last')
local tokens = tonumber(b[1]) or burst
local last = tonumber(b[2]) or now
tokens = math.min(burst, tokens + math.max(0, now - last) / 1000 * rate)
local wait = 0
if tokens >= cost then tokens = tokens - cost else wait = math.max(1, math.ceil((cost - tokens) / rate)) end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'last', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / rate * 1000) + 1000)
return wait`;

/**
 * Shared buckets in Redis: one limit across every ingestion replica (ADR 0018). If Redis does not answer, the
 * request is judged by a process-local bucket instead of being refused (the enqueue that follows needs Redis anyway).
 */
export class RedisRateLimiter implements RateLimiter {
  readonly #r: Redis;
  readonly #prefix: string;
  readonly #fallback = new LocalRateLimiter();
  readonly #logger: Logger | undefined;
  #warned = 0;
  constructor(redis: Redis, prefix: string, logger?: Logger) {
    this.#r = redis;
    this.#prefix = prefix;
    this.#logger = logger;
    this.#r.defineCommand('rlTake', { numberOfKeys: 1, lua: TAKE });
  }
  async take(id: string, cost: number, ratePerSec: number, burst = ratePerSec * 2): Promise<number> {
    try {
      const cmd = (this.#r as unknown as { rlTake: (...a: (string | number)[]) => Promise<number> }).rlTake;
      return Number(await cmd.call(this.#r, `${this.#prefix}rl:${id}`, ratePerSec, burst, cost));
    } catch (err) {
      if (Date.now() - this.#warned > 60_000) {
        this.#warned = Date.now();
        this.#logger?.warn({ err }, 'rate limiter: Redis unavailable, using process-local buckets');
      }
      return this.#fallback.take(id, cost, ratePerSec, burst);
    }
  }
}
