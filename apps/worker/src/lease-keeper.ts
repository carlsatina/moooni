import type { Logger } from '@moooni/shared';
import type { QueueJob, TelemetryQueue } from '@moooni/queue';
import type { MetricsBuffer } from '@moooni/telemetry-storage';

/**
 * Keeps a worker's leases alive while it writes (a ClickHouse insert under load can outlast the visibility timeout;
 * without this the jobs reappear and a second worker writes them again). Every third of the timeout it extends the jobs
 * still held. A job another worker re-leased in the meantime is reported and dropped; the write still finishes, and
 * storage idempotency (event ids) absorbs the duplicate.
 */
export class LeaseKeeper {
  readonly #held = new Map<string, Pick<QueueJob, 'id' | 'lane' | 'attempts'>>();
  readonly #timer: NodeJS.Timeout;
  #inflight: Promise<void> | null = null;
  readonly #queue: TelemetryQueue;
  readonly #visibilityMs: number;
  readonly #logger: Logger;
  readonly #metrics: MetricsBuffer | undefined;

  constructor(queue: TelemetryQueue, visibilityMs: number, logger: Logger, metrics?: MetricsBuffer) {
    this.#queue = queue;
    this.#visibilityMs = visibilityMs;
    this.#logger = logger;
    this.#metrics = metrics;
    this.#timer = setInterval(() => void this.#extend(), Math.max(10, Math.floor(visibilityMs / 3)));
    this.#timer.unref();
  }

  add(jobs: QueueJob[]): void {
    for (const j of jobs) this.#held.set(j.id, { id: j.id, lane: j.lane, attempts: j.attempts });
  }

  /** Stop extending these jobs; waits for an extension already in flight so it cannot land after an ack or fail. */
  async release(ids: string[]): Promise<void> {
    await this.#inflight;
    for (const id of ids) this.#held.delete(id);
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#inflight;
    this.#held.clear();
  }

  #extend(): Promise<void> {
    if (this.#inflight || this.#held.size === 0) return Promise.resolve();
    const jobs = [...this.#held.values()];
    this.#inflight = this.#queue
      .extend(jobs, this.#visibilityMs)
      .then((kept) => {
        const ok = new Set(kept);
        const lost = jobs.filter((j) => !ok.has(j.id) && this.#held.has(j.id));
        if (lost.length === 0) return;
        for (const j of lost) this.#held.delete(j.id);
        this.#metrics?.inc('worker.lease.lost', lost.length);
        this.#logger.warn({ jobs: lost.map((j) => j.id) }, 'lease lost during a long write; another worker may write these jobs too');
      })
      .catch((err: unknown) => this.#logger.warn({ err }, 'lease extension failed'))
      .finally(() => {
        this.#inflight = null;
      });
    return this.#inflight;
  }
}
