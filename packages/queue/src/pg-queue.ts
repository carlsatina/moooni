import pg from 'pg';
import type { Lane, NormalizedEvent } from '@moooni/telemetry-schema';
import type { EnqueueResult, JobKind, QueueJob, QueueStats, TelemetryQueue } from './types.ts';

export interface PgQueueOptions {
  /** Maximum events pending in the queue before NORMAL/LOW lanes are refused. HIGH lane gets 20% headroom. */
  maxPendingEvents: number;
  /** How often the cached depth is refreshed (enqueue never counts rows itself). */
  depthRefreshMs?: number;
}

/**
 * PostgreSQL queue for the lightweight profile: `FOR UPDATE SKIP LOCKED` leasing with a
 * visibility timeout (no long transactions held by workers), priority lanes, bounded depth.
 */
export class PgQueue implements TelemetryQueue {
  readonly #pool: pg.Pool;
  readonly #opts: Required<PgQueueOptions>;
  #depth = 0;
  #depthAt = 0;
  #refreshing: Promise<void> | null = null;

  constructor(pool: pg.Pool, opts: PgQueueOptions) {
    this.#pool = pool;
    this.#opts = { depthRefreshMs: 1000, ...opts };
  }

  async #currentDepth(): Promise<number> {
    if (Date.now() - this.#depthAt > this.#opts.depthRefreshMs) {
      this.#refreshing ??= this.#pool
        .query<{ n: string }>('SELECT coalesce(sum(event_count), 0)::bigint AS n FROM ingest.queue')
        .then((r) => {
          this.#depth = Number(r.rows[0]?.n ?? 0);
          this.#depthAt = Date.now();
        })
        .finally(() => {
          this.#refreshing = null;
        });
      await this.#refreshing;
    }
    return this.#depth;
  }

  async enqueue(kind: JobKind, lane: Lane, events: NormalizedEvent[]): Promise<EnqueueResult> {
    if (events.length === 0) return { ok: true };
    const limit = lane === 0 ? this.#opts.maxPendingEvents * 1.2 : this.#opts.maxPendingEvents;
    const depth = await this.#currentDepth();
    if (depth + events.length > limit) return { ok: false, retryAfterSec: 5 };
    await this.#pool.query(
      'INSERT INTO ingest.queue (kind, lane, event_count, payload) VALUES ($1, $2, $3, $4)',
      [kind, lane, events.length, JSON.stringify(events)],
    );
    this.#depth += events.length; // optimistic until next refresh
    return { ok: true };
  }

  async lease(max: number, visibilityTimeoutMs = 60_000): Promise<QueueJob[]> {
    const { rows } = await this.#pool.query<{
      id: string;
      kind: JobKind;
      lane: Lane;
      attempts: number;
      payload: NormalizedEvent[];
      enqueued_at: Date;
    }>(
      `WITH c AS (
         SELECT id FROM ingest.queue
         WHERE available_at <= now()
         ORDER BY lane, id
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE ingest.queue q
       SET attempts = q.attempts + 1, available_at = now() + ($2::int * interval '1 millisecond')
       FROM c WHERE q.id = c.id
       RETURNING q.id, q.kind, q.lane, q.attempts, q.payload, q.enqueued_at`,
      [max, visibilityTimeoutMs],
    );
    return rows
      .map((r) => ({
        id: String(r.id),
        kind: r.kind,
        lane: r.lane,
        attempts: r.attempts,
        events: r.payload,
        enqueuedAt: r.enqueued_at.getTime(),
      }))
      .sort((a, b) => a.lane - b.lane || Number(a.id) - Number(b.id));
  }

  async extend(jobs: Pick<QueueJob, 'id' | 'lane' | 'attempts'>[], visibilityTimeoutMs: number): Promise<string[]> {
    if (jobs.length === 0) return [];
    // Held = same attempts as when leased: every lease increments it, so another worker's lease does not match. An
    // expired lease nobody has taken yet is still ours and is extended.
    const { rows } = await this.#pool.query<{ id: string }>(
      `UPDATE ingest.queue q SET available_at = now() + ($3::int * interval '1 millisecond')
       FROM unnest($1::bigint[], $2::int[]) AS t(id, attempts)
       WHERE q.id = t.id AND q.attempts = t.attempts
       RETURNING q.id`,
      [jobs.map((j) => j.id), jobs.map((j) => j.attempts), visibilityTimeoutMs],
    );
    return rows.map((r) => String(r.id));
  }

  async ack(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.#pool.query('DELETE FROM ingest.queue WHERE id = ANY($1::bigint[])', [ids]);
  }

  async fail(job: QueueJob, error: string, maxAttempts: number): Promise<'retry' | 'dead'> {
    const msg = error.slice(0, 2000);
    if (job.attempts >= maxAttempts) {
      await this.#pool.query(
        `WITH d AS (DELETE FROM ingest.queue WHERE id = $1 RETURNING *)
         INSERT INTO ingest.dead_letter (id, kind, lane, event_count, payload, attempts, enqueued_at, last_error)
         SELECT id, kind, lane, event_count, payload, attempts, enqueued_at, $2 FROM d
         ON CONFLICT (id) DO NOTHING`,
        [job.id, msg],
      );
      return 'dead';
    }
    // Exponential backoff with full jitter: up to 1s, 2s, 4s ... capped at 5 minutes.
    const backoff = Math.round(Math.random() * Math.min(300_000, 1000 * 2 ** (job.attempts - 1)));
    await this.#pool.query(
      `UPDATE ingest.queue SET available_at = now() + ($2::int * interval '1 millisecond'), last_error = $3 WHERE id = $1`,
      [job.id, backoff, msg],
    );
    return 'retry';
  }

  async stats(): Promise<QueueStats> {
    const { rows } = await this.#pool.query<{
      jobs: string;
      events: string;
      oldest: Date | null;
      dead: string;
    }>(
      `SELECT count(*)::bigint AS jobs, coalesce(sum(event_count),0)::bigint AS events, min(enqueued_at) AS oldest,
              (SELECT count(*) FROM ingest.dead_letter)::bigint AS dead
       FROM ingest.queue`,
    );
    const r = rows[0]!;
    return {
      pendingJobs: Number(r.jobs),
      pendingEvents: Number(r.events),
      oldestPendingAgeMs: r.oldest ? Math.max(0, Date.now() - r.oldest.getTime()) : null,
      deadLetterJobs: Number(r.dead),
    };
  }

  async close(): Promise<void> {
    /* pool is owned by the caller */
  }
}
