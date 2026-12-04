import type { Logger } from '@moooni/shared';
import type { InfraProcessor } from './infra/processor.ts';
import type { TraceProcessor } from './traces/processor.ts';
import type { QueueJob, TelemetryQueue } from '@moooni/queue';
import type { AnalyticsStore, LogStore, MetricsBuffer } from '@moooni/telemetry-storage';
import type { EventType, NormalizedEvent } from '@moooni/telemetry-schema';
import type { ErrorProcessor } from './errors/processor.ts';

export interface TelemetryWorkerDeps {
  queue: TelemetryQueue;
  logs: LogStore;
  analytics: AnalyticsStore;
  errors: ErrorProcessor;
  infra: InfraProcessor;
  traces?: TraceProcessor;
  metrics: MetricsBuffer;
  logger: Logger;
  batchJobs: number;
  pollIntervalMs: number;
  maxAttempts: number;
  concurrency: number;
}

/** Event types that have a storage sink in the current phase. Ingestion only accepts these. */
export const SUPPORTED_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>(['LOG', 'ERROR', 'PAGE_VIEW', 'CUSTOM_EVENT', 'METRIC', 'HEARTBEAT', 'TRANSACTION']);

/**
 * Drains the ingest queue into telemetry storage. Bulk-writes all events from a lease in one
 * statement per sink; if that fails it retries job by job so one poison batch cannot block others.
 */
export class TelemetryWorker {
  readonly #d: TelemetryWorkerDeps;
  #running = false;
  #loops: Promise<void>[] = [];
  #wake: (() => void) | null = null;

  constructor(deps: TelemetryWorkerDeps) {
    this.#d = deps;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    for (let i = 0; i < this.#d.concurrency; i++) this.#loops.push(this.#loop());
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#wake?.();
    await Promise.all(this.#loops);
    this.#loops = [];
  }

  async #sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      this.#wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  async #loop(): Promise<void> {
    let idle = this.#d.pollIntervalMs;
    while (this.#running) {
      try {
        const n = await this.runOnce();
        if (n > 0) {
          idle = this.#d.pollIntervalMs;
          continue;
        }
      } catch (err) {
        this.#d.logger.error({ err }, 'worker iteration failed');
      }
      await this.#sleep(idle);
      idle = Math.min(idle * 2, 2000);
    }
  }

  /** Lease and process one round of jobs. Returns number of jobs handled. Exposed for tests. */
  async runOnce(): Promise<number> {
    const jobs = await this.#d.queue.lease(this.#d.batchJobs);
    if (jobs.length === 0) return 0;
    try {
      await this.#write(jobs.flatMap((j) => j.events));
      await this.#d.queue.ack(jobs.map((j) => j.id));
      this.#recordLag(jobs);
    } catch (err) {
      this.#d.logger.warn({ err, jobs: jobs.length }, 'bulk write failed; isolating jobs');
      for (const job of jobs) await this.#processSingle(job);
    }
    return jobs.length;
  }

  async #processSingle(job: QueueJob): Promise<void> {
    try {
      await this.#write(job.events);
      await this.#d.queue.ack([job.id]);
      this.#recordLag([job]);
    } catch (err) {
      const outcome = await this.#d.queue.fail(job, (err as Error).message, this.#d.maxAttempts);
      this.#d.metrics.inc(outcome === 'dead' ? 'worker.jobs.dead' : 'worker.jobs.retried');
      this.#d.logger.error({ err, jobId: job.id, attempts: job.attempts, outcome }, 'job failed');
    }
  }

  async #write(events: NormalizedEvent[]): Promise<void> {
    const byType = new Map<EventType, NormalizedEvent[]>();
    for (const e of events) {
      const list = byType.get(e.eventType);
      if (list) list.push(e);
      else byType.set(e.eventType, [e]);
    }
    const started = performance.now();
    const analytics = [...(byType.get('PAGE_VIEW') ?? []), ...(byType.get('CUSTOM_EVENT') ?? [])];
    byType.delete('PAGE_VIEW');
    byType.delete('CUSTOM_EVENT');
    if (analytics.length) {
      const inserted = await this.#d.analytics.insert(analytics);
      this.#d.metrics.inc('worker.events.written', inserted);
      this.#d.metrics.inc('worker.events.duplicate', analytics.length - inserted);
    }
    for (const [type, list] of byType) {
      switch (type) {
        case 'LOG': {
          const inserted = await this.#d.logs.insert(list);
          this.#d.metrics.inc('worker.events.written', inserted);
          this.#d.metrics.inc('worker.events.duplicate', list.length - inserted);
          break;
        }
        case 'ERROR': {
          const r = await this.#d.errors.process(list);
          this.#d.metrics.inc('worker.events.written', r.stored);
          this.#d.metrics.inc('worker.events.duplicate', list.length - r.stored);
          this.#d.metrics.inc('worker.issues.new', r.newIssues.length);
          this.#d.metrics.inc('worker.issues.regressed', r.regressed.length);
          break;
        }
        case 'METRIC': {
          const stored = await this.#d.infra.metrics(list);
          this.#d.metrics.inc('worker.events.written', stored);
          this.#d.metrics.inc('worker.events.duplicate', list.length - stored);
          break;
        }
        case 'HEARTBEAT': {
          this.#d.metrics.inc('worker.events.written', await this.#d.infra.heartbeats(list));
          break;
        }
        case 'TRANSACTION': {
          if (!this.#d.traces) throw new Error('no trace processor configured');
          const stored = await this.#d.traces.process(list);
          this.#d.metrics.inc('worker.events.written', stored);
          this.#d.metrics.inc('worker.events.duplicate', list.length - stored);
          break;
        }
        default:
          // Not reachable for data accepted by ingestion; counted so it is visible if it happens.
          this.#d.metrics.inc('worker.events.unsupported', list.length);
          this.#d.logger.warn({ type, count: list.length }, 'dropping events without a sink');
      }
    }
    this.#d.metrics.observe('worker.write_ms', performance.now() - started);
  }

  #recordLag(jobs: QueueJob[]): void {
    const now = Date.now();
    for (const j of jobs) this.#d.metrics.observe('worker.lag_ms', now - j.enqueuedAt);
  }
}
