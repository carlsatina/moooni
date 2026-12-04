import type { Lane, NormalizedEvent } from '@moooni/telemetry-schema';

/** Logical stream a job belongs to; workers route jobs to the matching sink. */
export type JobKind = 'telemetry';

export interface QueueJob {
  id: string;
  kind: JobKind;
  lane: Lane;
  attempts: number;
  events: NormalizedEvent[];
  enqueuedAt: number;
}

export interface QueueStats {
  pendingJobs: number;
  pendingEvents: number;
  oldestPendingAgeMs: number | null;
  deadLetterJobs: number;
}

export interface EnqueueResult {
  ok: boolean;
  /** Set when the queue refused the batch because it is full. */
  retryAfterSec?: number;
}

/**
 * Durable batch queue (ADR 0003). Ingestion enqueues a batch, gets an ack only after the
 * batch is durably stored. Workers lease jobs; unacked leases reappear after the visibility timeout.
 */
export interface TelemetryQueue {
  enqueue(kind: JobKind, lane: Lane, events: NormalizedEvent[]): Promise<EnqueueResult>;
  /** Lease up to `max` jobs, highest-priority lanes first. */
  lease(max: number, visibilityTimeoutMs?: number): Promise<QueueJob[]>;
  ack(ids: string[]): Promise<void>;
  /**
   * Keep leased jobs hidden for another `visibilityTimeoutMs` (a worker whose write outlasts the lease). Only jobs this
   * lease still holds are extended: the job's `attempts` identifies the lease, so a job that was acked, or re-leased by
   * another worker after its lease expired, is left alone. Never call it for a job after `fail` (that would postpone
   * its retry). Returns the ids extended.
   */
  extend(jobs: Pick<QueueJob, 'id' | 'lane' | 'attempts'>[], visibilityTimeoutMs: number): Promise<string[]>;
  /** Make the job visible again after a backoff, or dead-letter it once attempts are exhausted. */
  fail(job: QueueJob, error: string, maxAttempts: number): Promise<'retry' | 'dead'>;
  stats(): Promise<QueueStats>;
  close(): Promise<void>;
}
