import type { Logger } from '@moooni/shared';
import type { InfraProcessor } from './infra/processor.ts';
import type { TraceProcessor } from './traces/processor.ts';
import type { QueueJob, TelemetryQueue } from '@moooni/queue';
import type { AnalyticsStore, LogStore, MetricsBuffer } from '@moooni/telemetry-storage';
import type { EventType, NormalizedEvent } from '@moooni/telemetry-schema';
import type { ErrorProcessor } from './errors/processor.ts';
import { LeaseKeeper } from './lease-keeper.ts';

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
  /**
   * When a lease returns fewer than `batchJobs` jobs, keep leasing for up to this long before writing (fewer, larger
   * inserts; ADR 0022). 0 = write what the first lease returned.
   */
  lingerMs?: number;
  /** How long a lease hides a job; the worker extends it while it is still writing. Default 60 s. */
  visibilityTimeoutMs?: number;
  pollIntervalMs: number;
  maxAttempts: number;
  concurrency: number;
  /**
   * Which of these projects still exist. Events of deleted projects are dropped: they may still be queued, or be
   * accepted for a few seconds on cached ingestion keys, after the deletion purged the project's data.
   */
  liveProjects?: (projectIds: string[]) => Promise<Set<string>>;
}

/** `liveProjects` backed by the projects table (one indexed query per batch). */
export function prismaLiveProjects(prisma: { project: { findMany(args: { where: { id: { in: string[] } }; select: { id: true } }): Promise<{ id: string }[]> } }) {
  return async (projectIds: string[]): Promise<Set<string>> =>
    new Set((await prisma.project.findMany({ where: { id: { in: projectIds } }, select: { id: true } })).map((p) => p.id));
}

/** Most jobs per lease call (see runOnce). */
const LEASE_CHUNK = 25;

/** Event types that have a storage sink in the current phase. Ingestion only accepts these. */
export const SUPPORTED_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>(['LOG', 'ERROR', 'PAGE_VIEW', 'CUSTOM_EVENT', 'METRIC', 'HEARTBEAT', 'TRANSACTION']);

/**
 * Drains the ingest queue into telemetry storage. Bulk-writes all events from a lease in one
 * statement per sink; if that fails it retries job by job so one poison batch cannot block others.
 */
export class TelemetryWorker {
  readonly #d: TelemetryWorkerDeps;
  #running = false;
  #stopping = false;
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
    this.#stopping = true;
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
    // Lease in chunks: one Redis lease call moves the jobs' payloads in a single script run, which blocks Redis for
    // every client (100 jobs ≈ 4 MB ≈ 30 ms).
    const vis = this.#d.visibilityTimeoutMs ?? 60_000;
    let keeper: LeaseKeeper | null = null;
    const lease = async (n: number) => {
      const got = await this.#d.queue.lease(Math.min(n, LEASE_CHUNK), vis);
      keeper?.add(got);
      return got;
    };
    const jobs = await lease(this.#d.batchJobs);
    if (jobs.length === 0) return 0;
    // From here until ack/fail the leases are kept alive (linger, the bulk write, and the job-by-job fallback).
    keeper = new LeaseKeeper(this.#d.queue, vis, this.#d.logger, this.#d.metrics);
    keeper.add(jobs);
    try {
      await this.#fill(jobs, lease);
      try {
        await this.#write(jobs.flatMap((j) => j.events));
        await keeper.release(jobs.map((j) => j.id));
        await this.#d.queue.ack(jobs.map((j) => j.id));
        this.#recordLag(jobs);
      } catch (err) {
        this.#d.logger.warn({ err, jobs: jobs.length }, 'bulk write failed; isolating jobs');
        for (const job of jobs) await this.#processSingle(job, keeper);
      }
    } finally {
      await keeper.stop();
    }
    return jobs.length;
  }

  /** Leases more jobs until the batch is full, the queue is empty, or the linger time is over. */
  async #fill(jobs: QueueJob[], lease: (n: number) => Promise<QueueJob[]>): Promise<void> {
    while (jobs.length < this.#d.batchJobs && jobs.length % LEASE_CHUNK === 0) {
      const more = await lease(this.#d.batchJobs - jobs.length);
      jobs.push(...more);
      if (more.length === 0) break;
    }
    const linger = this.#d.lingerMs ?? 0;
    if (linger > 0 && jobs.length < this.#d.batchJobs) {
      const deadline = Date.now() + linger;
      while (!this.#stopping && jobs.length < this.#d.batchJobs && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, Math.min(50, deadline - Date.now())));
        jobs.push(...(await lease(this.#d.batchJobs - jobs.length)));
      }
    }
  }

  async #processSingle(job: QueueJob, keeper: LeaseKeeper): Promise<void> {
    try {
      await this.#write(job.events);
      await keeper.release([job.id]);
      await this.#d.queue.ack([job.id]);
      this.#recordLag([job]);
    } catch (err) {
      await keeper.release([job.id]);
      const outcome = await this.#d.queue.fail(job, (err as Error).message, this.#d.maxAttempts);
      this.#d.metrics.inc(outcome === 'dead' ? 'worker.jobs.dead' : 'worker.jobs.retried');
      this.#d.logger.error({ err, jobId: job.id, attempts: job.attempts, outcome }, 'job failed');
    }
  }

  async #write(all: NormalizedEvent[]): Promise<void> {
    let events = all;
    if (this.#d.liveProjects && all.length) {
      const live = await this.#d.liveProjects([...new Set(all.map((e) => e.projectId))]);
      events = all.filter((e) => live.has(e.projectId));
      if (events.length < all.length) this.#d.metrics.inc('worker.events.dropped_deleted_project', all.length - events.length);
    }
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
