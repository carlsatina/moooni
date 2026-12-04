import type { Logger } from '@moooni/shared';
import type { AnalyticsStore, MetricStore, RetentionManager, UptimeStore, TraceStore } from '@moooni/telemetry-storage';
import type { PrismaClient } from '@moooni/database';

const DAY = 86_400_000;
const HOUR = 3_600_000;

/**
 * Runs `fn` unless another worker replica is running the job `name` right now (returns false then). The production
 * profile runs several workers; periodic housekeeping only needs one of them per tick.
 */
export type Exclusive = (name: string, fn: () => Promise<void>) => Promise<boolean>;

/**
 * Housekeeping: partitions ahead of time, retention, expired sessions and old analytics salts (hourly);
 * analytics daily rollups for today (every 5 minutes) and for yesterday (once after midnight).
 */
export class Maintenance {
  #timer: NodeJS.Timeout | null = null;
  #rollupTimer: NodeJS.Timeout | null = null;
  #metricTimer: NodeJS.Timeout | null = null;
  #lastFinalized: string | null = null;
  readonly #retention: RetentionManager;
  readonly #analytics: AnalyticsStore;
  readonly #prisma: PrismaClient;
  readonly #logger: Logger;
  readonly #metricStore: MetricStore | null;
  readonly #uptimeStore: UptimeStore | null;
  readonly #traceStore: TraceStore | null;
  readonly #exclusive: Exclusive;
  readonly #tenantRetention: { run(now?: Date): Promise<void> } | null;
  #metricHoursDone = false;
  constructor(
    retention: RetentionManager,
    analytics: AnalyticsStore,
    prisma: PrismaClient,
    logger: Logger,
    stores: { metrics?: MetricStore; uptime?: UptimeStore; traces?: TraceStore; exclusive?: Exclusive; tenantRetention?: { run(now?: Date): Promise<void> } } = {},
  ) {
    this.#exclusive = stores.exclusive ?? (async (_name, fn) => (await fn(), true));
    this.#metricStore = stores.metrics ?? null;
    this.#uptimeStore = stores.uptime ?? null;
    this.#traceStore = stores.traces ?? null;
    this.#tenantRetention = stores.tenantRetention ?? null;
    this.#retention = retention;
    this.#analytics = analytics;
    this.#prisma = prisma;
    this.#logger = logger;
  }

  /**
   * Roll up completed UTC days. Queries read today from raw events, so only past days matter.
   * Yesterday and the day before are recomputed every run (hourly) to absorb late events; the two
   * days before that are recomputed once per worker start.
   */
  async rollups(now = new Date()): Promise<void> {
    const today = Math.floor(now.getTime() / DAY) * DAY;
    const back = this.#lastFinalized === null ? 4 : 2;
    for (let d = back; d >= 1; d--) {
      await this.#analytics.rollupDay(new Date(today - d * DAY));
      await this.#uptimeStore?.rollupDay(new Date(today - d * DAY));
    }
    this.#lastFinalized = new Date(today).toISOString().slice(0, 10);
  }

  /**
   * Hourly infrastructure rollups (ADR 0013). The last 2 complete hours are recomputed every run (late samples and
   * agent backfill after short outages); after a start, the last 26 hours, so a restart or a longer agent outage
   * (backfilled from its disk buffer) is covered.
   */
  async metricRollups(now = new Date()): Promise<void> {
    const hour = Math.floor(now.getTime() / HOUR) * HOUR;
    const back = this.#metricHoursDone ? 2 : 26;
    for (let h = back; h >= 1; h--) await this.#metricStore?.rollupHour(new Date(hour - h * HOUR));
    // Transaction rollups include the current hour (long-range performance views end at "now").
    for (let h = back; h >= 0; h--) await this.#traceStore?.rollupHour(new Date(hour - h * HOUR));
    this.#metricHoursDone = true;
  }

  async runOnce(): Promise<void> {
    await this.#retention.ensurePartitions();
    const { dropped } = await this.#retention.applyRetention();
    if (dropped.length) this.#logger.info({ dropped }, 'retention dropped partitions');
    await this.#tenantRetention?.run();
    const { count } = await this.#prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    if (count) this.#logger.info({ count }, 'expired sessions removed');
    // Destroy visitor-hash salts older than today: past hashes can no longer be linked to anyone.
    const keep = `analytics.salt.${new Date().toISOString().slice(0, 10)}`;
    await this.#prisma.systemSetting.deleteMany({ where: { key: { startsWith: 'analytics.salt.', not: keep } } });
  }
  /** One replica at a time: periodic jobs (and the initial rollups) go through the exclusive guard. */
  guarded(job: 'maintenance' | 'rollups' | 'metric-rollups'): Promise<void> {
    const fn = { maintenance: () => this.runOnce(), rollups: () => this.rollups(), 'metric-rollups': () => this.metricRollups() }[job];
    return this.#exclusive(job, fn).then(
      (ran) => void (ran || this.#logger.debug({ job }, 'skipped: running on another worker')),
      (err) => this.#logger.error({ err, job }, 'maintenance job failed'),
    );
  }

  start(intervalMs = 3_600_000): void {
    this.#timer ??= setInterval(() => void this.guarded('maintenance'), intervalMs);
    this.#timer.unref();
    this.#rollupTimer ??= setInterval(() => void this.guarded('rollups'), 60 * 60_000);
    this.#rollupTimer.unref();
    this.#metricTimer ??= setInterval(() => void this.guarded('metric-rollups'), 10 * 60_000);
    this.#metricTimer.unref();
  }
  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    if (this.#rollupTimer) clearInterval(this.#rollupTimer);
    if (this.#metricTimer) clearInterval(this.#metricTimer);
    this.#timer = this.#rollupTimer = this.#metricTimer = null;
  }
}
