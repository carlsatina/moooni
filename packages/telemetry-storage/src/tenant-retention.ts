import type pg from 'pg';
import type { ClickHouseClient } from '@clickhouse/client';
import type { RetentionCategory } from '@moooni/shared';

/** Raw tables per category; all have organization_id, project_id and ts. */
const TABLES: Record<RetentionCategory, string[]> = {
  logs: ['logs'],
  errors: ['error_events'],
  traces: ['transactions', 'spans'],
  metrics: ['metrics_host', 'metrics_container', 'metrics_process', 'app_metrics'],
  analytics: ['analytics_events'],
  uptime: ['uptime_results'],
};
const BATCH = 5_000;

/**
 * Deletes one project's raw telemetry of a category older than a cutoff: per-tenant retention shorter than the platform
 * retention (ADR 0027). Raw tables live in ClickHouse when it is configured; error dedup ids and issues always live in
 * PostgreSQL.
 */
export class TenantRetentionPurge {
  readonly #pool: pg.Pool;
  readonly #ch: ClickHouseClient | null;
  constructor(pool: pg.Pool, clickhouse?: ClickHouseClient | null) {
    this.#pool = pool;
    this.#ch = clickhouse ?? null;
  }

  /** Returns the PostgreSQL rows deleted (ClickHouse lightweight deletes do not report a count). */
  async purge(organizationId: string, projectId: string, category: RetentionCategory, before: Date): Promise<number> {
    let deleted = 0;
    for (const t of TABLES[category]) {
      if (this.#ch)
        await this.#ch.command({
          query: `DELETE FROM ${t} WHERE organization_id = {o:UUID} AND project_id = {p:UUID} AND ts < {b:DateTime64(3, 'UTC')}`,
          query_params: { o: organizationId, p: projectId, b: before.getTime() / 1000 },
        });
      else deleted += await this.#pgBatches(t, organizationId, projectId, before);
    }
    if (category === 'errors') {
      deleted += await this.#pgBatches('error_event_ids', organizationId, projectId, before);
      // An issue without occurrences inside the retention goes with them (as with platform retention).
      const r = await this.#pool.query('DELETE FROM telemetry.issues WHERE organization_id = $1 AND project_id = $2 AND last_seen < $3', [organizationId, projectId, before]);
      deleted += r.rowCount ?? 0;
    }
    return deleted;
  }

  /** Small batches, so a large first purge never holds long locks or competes with ingestion for long. */
  async #pgBatches(table: string, organizationId: string, projectId: string, before: Date): Promise<number> {
    let total = 0;
    for (;;) {
      const r = await this.#pool.query(
        `WITH d AS (
           SELECT tableoid, ctid FROM telemetry.${table}
           WHERE organization_id = $1 AND project_id = $2 AND ts < $3 LIMIT ${BATCH}
         )
         DELETE FROM telemetry.${table} x USING d WHERE x.tableoid = d.tableoid AND x.ctid = d.ctid`,
        [organizationId, projectId, before],
      );
      total += r.rowCount ?? 0;
      if ((r.rowCount ?? 0) < BATCH) return total;
    }
  }
}
