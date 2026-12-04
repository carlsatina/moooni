import { Redis } from 'ioredis';
import type { Lane, NormalizedEvent } from '@moooni/telemetry-schema';
import type { EnqueueResult, JobKind, QueueJob, QueueStats, TelemetryQueue } from './types.ts';
import { RedisRateLimiter, type RateLimiter } from './rate-limiter.ts';
import type { Logger } from '@moooni/shared';

export interface RedisQueueOptions {
  /** Maximum events pending before NORMAL/LOW lanes are refused; HIGH lane gets 20 % headroom. */
  maxPendingEvents: number;
  /** Key prefix, so several deployments can share a Redis. Default "moooni:q:". */
  prefix?: string;
}

const LANES = [0, 1, 2] as const;

/*
 * Data model (ADR 0018). Same semantics as the PostgreSQL queue:
 *   {p}seq            INCR job id
 *   {p}job:<id>       HASH kind, lane, attempts, events (JSON), count, enq (ms), err
 *   {p}ready:<lane>   ZSET id → available-at (ms). Leasing moves the score forward by the visibility timeout, so a
 *                     job whose worker died reappears; ack deletes it.
 *   {p}events         pending event counter (bounded depth)
 *   {p}dead           LIST of dead-lettered job JSON
 * Every state change is one Lua script, so it is atomic. All keys share the {p} hash tag (Redis Cluster safe).
 */
const ENQUEUE = `
local limit = tonumber(ARGV[5])
local depth = tonumber(redis.call('GET', KEYS[2]) or '0')
if depth + tonumber(ARGV[3]) > limit then return 0 end
local id = redis.call('INCR', KEYS[1])
redis.call('HSET', KEYS[3] .. id, 'kind', ARGV[1], 'lane', ARGV[2], 'attempts', 0, 'count', ARGV[3], 'events', ARGV[4], 'enq', ARGV[6])
redis.call('ZADD', KEYS[4], ARGV[6], id)
redis.call('INCRBY', KEYS[2], ARGV[3])
return id`;

// KEYS: job prefix, ready:0, ready:1, ready:2. ARGV: now, visibility, max.
const LEASE = `
local now, vis, max = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local out = {}
for i = 2, #KEYS do
  if #out >= max then break end
  local ids = redis.call('ZRANGEBYSCORE', KEYS[i], '-inf', now, 'LIMIT', 0, max - #out)
  for _, id in ipairs(ids) do
    local key = KEYS[1] .. id
    if redis.call('EXISTS', key) == 1 then
      redis.call('ZADD', KEYS[i], now + vis, id)
      local attempts = redis.call('HINCRBY', key, 'attempts', 1)
      local f = redis.call('HMGET', key, 'kind', 'lane', 'events', 'enq')
      table.insert(out, { id, f[1], f[2], attempts, f[3], f[4] })
    else
      redis.call('ZREM', KEYS[i], id)
    end
  end
end
return out`;

// KEYS: job prefix, ready:0, ready:1, ready:2. ARGV: now, visibility, then id, lane, attempts per job.
// Held = the job exists with the attempts of this lease (another worker's lease increments it).
const EXTEND = `
local now, vis = tonumber(ARGV[1]), tonumber(ARGV[2])
local out = {}
for i = 3, #ARGV, 3 do
  local id, zset = ARGV[i], KEYS[2 + tonumber(ARGV[i + 1])]
  local a = redis.call('HGET', KEYS[1] .. id, 'attempts')
  local score = redis.call('ZSCORE', zset, id)
  if a and tonumber(a) == tonumber(ARGV[i + 2]) and score then
    redis.call('ZADD', zset, 'XX', now + vis, id)
    table.insert(out, id)
  end
end
return out`;

// KEYS: job prefix, events counter, ready:0..2. ARGV: ids...
const ACK = `
local n = 0
for _, id in ipairs(ARGV) do
  local key = KEYS[1] .. id
  local c = redis.call('HGET', key, 'count')
  if c then
    n = n + tonumber(c)
    redis.call('DEL', key)
  end
  for i = 3, #KEYS do redis.call('ZREM', KEYS[i], id) end
end
if n > 0 then redis.call('DECRBY', KEYS[2], n) end
return n`;

// KEYS: job key, ready zset, events counter, dead list. ARGV: id, error, dead(0/1), available-at, dead record JSON prefix.
const FAIL = `
local key = KEYS[1]
if redis.call('EXISTS', key) == 0 then return 0 end
if ARGV[3] == '1' then
  local f = redis.call('HMGET', key, 'kind', 'lane', 'attempts', 'count', 'events', 'enq')
  redis.call('LPUSH', KEYS[4], cjson.encode({ id = ARGV[1], kind = f[1], lane = tonumber(f[2]), attempts = tonumber(f[3]),
    count = tonumber(f[4]), events = f[5], enqueuedAt = tonumber(f[6]), lastError = ARGV[2], deadAt = tonumber(ARGV[4]) }))
  redis.call('DECRBY', KEYS[3], tonumber(f[4]))
  redis.call('DEL', key)
  redis.call('ZREM', KEYS[2], ARGV[1])
  return 2
end
redis.call('HSET', key, 'err', ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1])
return 1`;

/**
 * Redis queue for the production profile (ADR 0018). Enqueue returns after Redis has applied the write; durability
 * across a Redis crash depends on its persistence settings (`appendonly yes`, `appendfsync everysec` loses at most
 * ~1 s on power loss; `always` loses nothing at a throughput cost).
 */
export class RedisQueue implements TelemetryQueue {
  readonly #r: Redis;
  readonly #ownsClient: boolean;
  readonly #opts: Required<RedisQueueOptions>;
  readonly #k: { seq: string; events: string; job: string; ready: (l: number) => string; dead: string };

  constructor(redis: Redis | string, opts: RedisQueueOptions) {
    this.#ownsClient = typeof redis === 'string';
    this.#r = typeof redis === 'string' ? new Redis(redis, { maxRetriesPerRequest: 3, enableReadyCheck: true }) : redis;
    this.#opts = { prefix: 'moooni:q:', ...opts };
    // A hash tag keeps every key in one slot (Lua scripts touch several keys).
    const p = `{${this.#opts.prefix}}`;
    this.#k = { seq: `${p}seq`, events: `${p}events`, job: `${p}job:`, ready: (l) => `${p}ready:${l}`, dead: `${p}dead` };
    this.#r.defineCommand('mqEnqueue', { numberOfKeys: 4, lua: ENQUEUE });
    this.#r.defineCommand('mqLease', { numberOfKeys: 4, lua: LEASE });
    this.#r.defineCommand('mqAck', { numberOfKeys: 5, lua: ACK });
    this.#r.defineCommand('mqExtend', { numberOfKeys: 4, lua: EXTEND });
    this.#r.defineCommand('mqFail', { numberOfKeys: 4, lua: FAIL });
  }

  /** Ingestion quotas shared by every replica, on this queue's connection. */
  rateLimiter(logger?: Logger): RateLimiter {
    return new RedisRateLimiter(this.#r, this.#opts.prefix, logger);
  }

  // ioredis adds defined commands at runtime.
  get #cmd() {
    return this.#r as unknown as Record<'mqEnqueue' | 'mqLease' | 'mqAck' | 'mqFail' | 'mqExtend', (...args: (string | number)[]) => Promise<unknown>>;
  }

  async enqueue(kind: JobKind, lane: Lane, events: NormalizedEvent[]): Promise<EnqueueResult> {
    if (events.length === 0) return { ok: true };
    const limit = lane === 0 ? Math.floor(this.#opts.maxPendingEvents * 1.2) : this.#opts.maxPendingEvents;
    const id = await this.#cmd.mqEnqueue(this.#k.seq, this.#k.events, this.#k.job, this.#k.ready(lane), kind, lane, events.length, JSON.stringify(events), limit, Date.now());
    return Number(id) > 0 ? { ok: true } : { ok: false, retryAfterSec: 5 };
  }

  async lease(max: number, visibilityTimeoutMs = 60_000): Promise<QueueJob[]> {
    const rows = (await this.#cmd.mqLease(this.#k.job, ...LANES.map((l) => this.#k.ready(l)), Date.now(), visibilityTimeoutMs, max)) as [string, string, string, number, string, string][];
    return rows.map(([id, kind, lane, attempts, events, enq]) => ({
      id: String(id),
      kind: kind as JobKind,
      lane: Number(lane) as Lane,
      attempts: Number(attempts),
      events: JSON.parse(events) as NormalizedEvent[],
      enqueuedAt: Number(enq),
    }));
  }

  async extend(jobs: Pick<QueueJob, 'id' | 'lane' | 'attempts'>[], visibilityTimeoutMs: number): Promise<string[]> {
    if (jobs.length === 0) return [];
    const args = jobs.flatMap((j) => [j.id, j.lane, j.attempts]);
    return ((await this.#cmd.mqExtend(this.#k.job, ...LANES.map((l) => this.#k.ready(l)), Date.now(), visibilityTimeoutMs, ...args)) as string[]).map(String);
  }

  async ack(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.#cmd.mqAck(this.#k.job, this.#k.events, ...LANES.map((l) => this.#k.ready(l)), ...ids);
  }

  async fail(job: QueueJob, error: string, maxAttempts: number): Promise<'retry' | 'dead'> {
    const dead = job.attempts >= maxAttempts;
    // Exponential backoff with full jitter: up to 1 s, 2 s, 4 s … capped at 5 minutes (as the PG queue).
    const at = dead ? Date.now() : Date.now() + Math.round(Math.random() * Math.min(300_000, 1000 * 2 ** (job.attempts - 1)));
    await this.#cmd.mqFail(`${this.#k.job}${job.id}`, this.#k.ready(job.lane), this.#k.events, this.#k.dead, job.id, error.slice(0, 2000), dead ? '1' : '0', at);
    return dead ? 'dead' : 'retry';
  }

  async stats(): Promise<QueueStats> {
    const m = this.#r.multi();
    for (const l of LANES) m.zcard(this.#k.ready(l));
    m.get(this.#k.events);
    m.llen(this.#k.dead);
    // The lowest score per lane is the job waiting longest there (leased jobs have future scores); its age comes
    // from its enqueue time. A job leased right now is not counted as "oldest" — an approximation for monitoring.
    for (const l of LANES) m.zrange(this.#k.ready(l), 0, 0);
    const res = (await m.exec())!.map(([err, v]) => {
      if (err) throw err;
      return v;
    });
    const jobs = (res[0] as number) + (res[1] as number) + (res[2] as number);
    let oldest: number | null = null;
    if (jobs > 0) {
      const heads = [...(res[5] as string[]), ...(res[6] as string[]), ...(res[7] as string[])];
      const enq = await Promise.all(heads.map((id) => this.#r.hget(`${this.#k.job}${id}`, 'enq')));
      const ts = enq.filter((x): x is string => !!x).map(Number);
      if (ts.length) oldest = Math.max(0, Date.now() - Math.min(...ts));
    }
    return { pendingJobs: jobs, pendingEvents: Math.max(0, Number(res[3] ?? 0)), oldestPendingAgeMs: oldest, deadLetterJobs: res[4] as number };
  }

  /** Dead-lettered jobs, newest first (for the admin view and replay tooling). */
  async deadLetters(limit = 50): Promise<{ id: string; kind: string; lane: number; attempts: number; count: number; lastError: string; enqueuedAt: number; deadAt: number }[]> {
    const raw = await this.#r.lrange(this.#k.dead, 0, limit - 1);
    return raw.map((x) => {
      const { events: _e, ...rest } = JSON.parse(x) as Record<string, unknown>;
      return rest as never;
    });
  }

  /** Deletes every key of this queue's prefix (pending, leased and dead-lettered jobs). Tests and emergency resets. */
  async purge(): Promise<void> {
    const pattern = `{${this.#opts.prefix}}*`.replace(/[[\]?]/g, '\\$&');
    let cursor = '0';
    do {
      const [next, keys] = await this.#r.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      if (keys.length) await this.#r.del(...keys);
    } while (cursor !== '0');
  }

  async close(): Promise<void> {
    if (this.#ownsClient) await this.#r.quit();
  }
}
