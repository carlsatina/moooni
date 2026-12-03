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
  /** Make the job visible again after a backoff, or dead-letter it once attempts are exhausted. */
  fail(job: QueueJob, error: string, maxAttempts: number): Promise<'retry' | 'dead'>;
  stats(): Promise<QueueStats>;
  close(): Promise<void>;
}
