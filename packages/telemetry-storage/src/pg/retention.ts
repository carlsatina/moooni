import type pg from 'pg';
import type { RetentionManager } from '../types.ts';

export interface PgRetentionOptions {
  logsDays: number;
  platformMetricsDays: number;
  /** Days ahead to pre-create partitions for. */
  precreateDays?: number;
}

const DAY = 86_400_000;
const dayStart = (t: number) => Math.floor(t / DAY) * DAY;
const fmt = (t: number) => new Date(t).toISOString().slice(0, 10).replaceAll('-', '');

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
    // Ingestion accepts events up to 7 days old; keep partitions for that window (bounded by retention).
    const back = Math.min(8, this.#opts.logsDays);
    for (let d = -back; d <= this.#opts.precreateDays; d++) {
      const start = today + d * DAY;
      const name = `logs_${fmt(start)}`;
      await this.#pool.query(
        `CREATE TABLE IF NOT EXISTS telemetry.${name} PARTITION OF telemetry.logs
         FOR VALUES FROM ('${new Date(start).toISOString()}') TO ('${new Date(start + DAY).toISOString()}')`,
      );
    }
  }

  async applyRetention(now = new Date()): Promise<{ dropped: string[] }> {
    const cutoff = dayStart(now.getTime()) - this.#opts.logsDays * DAY;
    const { rows } = await this.#pool.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_inherits i
       JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = p.relnamespace
       WHERE n.nspname = 'telemetry' AND p.relname = 'logs'`,
    );
    const dropped: string[] = [];
    for (const { name } of rows) {
      const m = /^logs_(\d{4})(\d{2})(\d{2})$/.exec(name);
      if (!m) continue;
      const start = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (start + DAY <= cutoff) {
        await this.#pool.query(`DROP TABLE IF EXISTS telemetry.${name}`);
        dropped.push(name);
      }
    }
    await this.#pool.query(
      `DELETE FROM telemetry.platform_metrics WHERE bucket < now() - ($1::int * interval '1 day')`,
      [this.#opts.platformMetricsDays],
    );
    return { dropped };
  }
}
