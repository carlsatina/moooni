import type pg from 'pg';
import type { PlatformMetricsStore } from '../types.ts';

export class PgPlatformMetricsStore implements PlatformMetricsStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async increment(values: Record<string, number>, at = new Date()): Promise<void> {
    const entries = Object.entries(values).filter(([, v]) => v !== 0 && Number.isFinite(v));
    if (entries.length === 0) return;
    const bucket = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
    await this.#pool.query(
      `INSERT INTO telemetry.platform_metrics (bucket, metric, value)
       SELECT $1, m, v FROM unnest($2::text[], $3::float8[]) AS t(m, v)
       ON CONFLICT (metric, bucket) DO UPDATE SET value = telemetry.platform_metrics.value + EXCLUDED.value`,
      [bucket, entries.map((e) => e[0]), entries.map((e) => e[1])],
    );
  }

  async series(metrics: string[], from: Date, to: Date) {
    const { rows } = await this.#pool.query(
      `SELECT metric, bucket, value FROM telemetry.platform_metrics
       WHERE metric = ANY($1::text[]) AND bucket >= $2 AND bucket < $3 ORDER BY bucket`,
      [metrics, from, to],
    );
    return rows.map((r) => ({
      metric: r.metric as string,
      ts: (r.bucket as Date).toISOString(),
      value: Number(r.value),
    }));
  }
}
