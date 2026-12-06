import type pg from 'pg';
import type { RetentionManager } from '../types.ts';

export interface PgRetentionOptions {
  logsDays: number;
  analyticsDays: number;
  analyticsRollupDays: number;
  errorsDays: number;
  metricsDays: number;
  metricsRollupDays: number;
  uptimeDays: number;
  uptimeRollupDays: number;
  tracesDays: number;
  tracesRollupDays: number;
  platformMetricsDays: number;
  /** Days ahead to pre-create partitions for. */
  precreateDays?: number;
}

const DAY = 86_400_000;
const dayStart = (t: number) => Math.floor(t / DAY) * DAY;
const fmt = (t: number) => new Date(t).toISOString().slice(0, 10).replaceAll('-', '');

/** Daily-partitioned tables and their retention in days. */
const PARTITIONED = (o: PgRetentionOptions) => [
  { table: 'logs', days: o.logsDays },
  { table: 'analytics_events', days: o.analyticsDays },
  { table: 'error_events', days: o.errorsDays },
  { table: 'error_event_ids', days: o.errorsDays },
  { table: 'metrics_host', days: o.metricsDays },
  { table: 'metrics_process', days: o.metricsDays },
  { table: 'app_metrics', days: o.metricsDays },
  { table: 'metrics_container', days: o.metricsDays },
  { table: 'uptime_results', days: o.uptimeDays },
  { table: 'transactions', days: o.tracesDays },
  { table: 'spans', days: o.tracesDays },
];

/**
 * Daily partitions for time-series tables. Retention drops whole partitions (cheap, no bloat,
 * no long-running DELETE competing with ingestion).
 */
export class PgRetentionManager implements RetentionManager {
  readonly #pool: pg.Pool;
  readonly #opts: Required<PgRetentionOptions>;
  constructor(pool: pg.Pool, opts: PgRetentionOptions) {
    this.#pool = pool;
    this.#opts = { precreateDays: 2, ...opts };
  }

  async ensurePartitions(now = new Date()): Promise<void> {
    const today = dayStart(now.getTime());
    for (const { table, days } of PARTITIONED(this.#opts)) {
      // Ingestion accepts events up to 7 days old; keep partitions for that window (bounded by retention).
      const back = Math.min(8, days);
      for (let d = -back; d <= this.#opts.precreateDays; d++) {
        const start = today + d * DAY;
        await this.#pool.query(
          `CREATE TABLE IF NOT EXISTS telemetry.${table}_${fmt(start)} PARTITION OF telemetry.${table}
           FOR VALUES FROM ('${new Date(start).toISOString()}') TO ('${new Date(start + DAY).toISOString()}')`,
        );
      }
    }
  }

  async applyRetention(now = new Date()): Promise<{ dropped: string[] }> {
    const dropped: string[] = [];
    for (const { table, days } of PARTITIONED(this.#opts)) {
      const cutoff = dayStart(now.getTime()) - days * DAY;
      const { rows } = await this.#pool.query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_inherits i
         JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
         JOIN pg_namespace n ON n.oid = p.relnamespace
         WHERE n.nspname = 'telemetry' AND p.relname = $1`,
        [table],
      );
      const re = new RegExp(`^${table}_(\\d{4})(\\d{2})(\\d{2})$`);
      for (const { name } of rows) {
        const m = re.exec(name);
        if (!m) continue;
        const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        if (start + DAY <= cutoff) {
          await this.#pool.query(`DROP TABLE IF EXISTS telemetry.${name}`);
          dropped.push(name);
        }
      }
    }
    await this.#pool.query(`DELETE FROM telemetry.platform_metrics WHERE bucket < now() - ($1::int * interval '1 day')`, [
      this.#opts.platformMetricsDays,
    ]);
    await this.#pool.query(`DELETE FROM telemetry.log_volume WHERE slot < now() - ($1::int * interval '1 day')`, [this.#opts.logsDays]);
    for (const t of ['metrics_host_1h', 'metrics_container_1h'])
      await this.#pool.query(`DELETE FROM telemetry.${t} WHERE hour < now() - ($1::int * interval '1 day')`, [this.#opts.metricsRollupDays]);
    await this.#pool.query(`DELETE FROM telemetry.uptime_daily WHERE day < (now() - ($1::int * interval '1 day'))::date`, [this.#opts.uptimeRollupDays]);
    await this.#pool.query(`DELETE FROM telemetry.transactions_1h WHERE hour < now() - ($1::int * interval '1 day')`, [this.#opts.tracesRollupDays]);
    await this.#pool.query(`DELETE FROM telemetry.uptime_state_changes WHERE ts < now() - ($1::int * interval '1 day')`, [this.#opts.uptimeRollupDays]);
    // Issues with no occurrence left within retention disappear with their last events.
    await this.#pool.query(`DELETE FROM telemetry.issues WHERE last_seen < now() - ($1::int * interval '1 day')`, [this.#opts.errorsDays]);
    await this.#pool.query(`DELETE FROM telemetry.analytics_daily WHERE day < (now() - ($1::int * interval '1 day'))::date`, [
      this.#opts.analyticsRollupDays,
    ]);
    return { dropped };
  }
}
