import type pg from 'pg';
import { PgQueue } from './pg-queue.ts';
import { RedisQueue } from './redis-queue.ts';
import type { TelemetryQueue } from './types.ts';
import { LocalRateLimiter, type RateLimiter } from './rate-limiter.ts';
import type { Logger } from '@moooni/shared';

export interface QueueSettings {
  driver: 'pg' | 'redis';
  redisUrl: string | undefined;
  prefix: string;
  maxPendingEvents: number;
}

/** Ingestion quotas for the configured queue: shared in Redis, process-local otherwise. */
export function createRateLimiter(queue: TelemetryQueue, logger?: Logger): RateLimiter {
  return queue instanceof RedisQueue ? queue.rateLimiter(logger) : new LocalRateLimiter();
}

/** The configured TelemetryQueue (QUEUE_DRIVER). The PostgreSQL queue shares the caller's pool. */
export function createQueue(s: QueueSettings, pool: pg.Pool): TelemetryQueue {
  if (s.driver === 'redis') return new RedisQueue(s.redisUrl!, { maxPendingEvents: s.maxPendingEvents, prefix: s.prefix });
  return new PgQueue(pool, { maxPendingEvents: s.maxPendingEvents });
}
