import type pg from 'pg';
import { PgQueue } from './pg-queue.ts';
import { RedisQueue } from './redis-queue.ts';
import type { TelemetryQueue } from './types.ts';

export interface QueueSettings {
  driver: 'pg' | 'redis';
  redisUrl: string | undefined;
  prefix: string;
  maxPendingEvents: number;
}

/** The configured TelemetryQueue (QUEUE_DRIVER). The PostgreSQL queue shares the caller's pool. */
export function createQueue(s: QueueSettings, pool: pg.Pool): TelemetryQueue {
  if (s.driver === 'redis') return new RedisQueue(s.redisUrl!, { maxPendingEvents: s.maxPendingEvents, prefix: s.prefix });
  return new PgQueue(pool, { maxPendingEvents: s.maxPendingEvents });
}
