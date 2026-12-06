import type pg from 'pg';

/** Every tenant-scoped telemetry table. Add new tables here so deletions never leave data behind. */
const TABLES = ['logs', 'log_volume', 'analytics_events', 'analytics_daily', 'error_events', 'error_event_ids', 'issues', 'metrics_host', 'metrics_container', 'metrics_process', 'app_metrics', 'metrics_host_1h', 'metrics_container_1h', 'uptime_results', 'uptime_daily', 'uptime_state_changes', 'transactions', 'spans', 'transaction_names', 'transactions_1h'] as const;

/** Removes all telemetry of a deleted project or organization. */
export class PgTelemetryPurge {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }
  async project(organizationId: string, projectId: string): Promise<void> {
    for (const t of TABLES)
      await this.#pool.query(`DELETE FROM telemetry.${t} WHERE organization_id = $1 AND project_id = $2`, [organizationId, projectId]);
  }
  async organization(organizationId: string): Promise<void> {
    for (const t of TABLES) await this.#pool.query(`DELETE FROM telemetry.${t} WHERE organization_id = $1`, [organizationId]);
    // Usage stays when a project is deleted (it counted toward the organization's month), and goes with the organization.
    await this.#pool.query('DELETE FROM telemetry.usage_daily WHERE organization_id = $1', [organizationId]);
  }
}
