import type { ClickHouseClient } from '@clickhouse/client';

/** Tenant-scoped ClickHouse tables (keep in step with CH_MIGRATIONS so deletions never leave data behind). */
export const CH_TENANT_TABLES = ['logs', 'log_volume', 'analytics_events', 'analytics_daily', 'metrics_host', 'metrics_container', 'metrics_process', 'app_metrics', 'metrics_host_1h', 'metrics_container_1h', 'transactions', 'spans', 'transactions_1h', 'error_events', 'uptime_results', 'uptime_daily'] as const;

/** Removes all ClickHouse telemetry of a deleted project or organization (lightweight deletes, applied at once). */
export class ChTelemetryPurge {
  readonly #ch: ClickHouseClient;
  constructor(ch: ClickHouseClient) {
    this.#ch = ch;
  }
  async project(organizationId: string, projectId: string): Promise<void> {
    for (const t of CH_TENANT_TABLES)
      await this.#ch.command({ query: `DELETE FROM ${t} WHERE organization_id = {o:UUID} AND project_id = {p:UUID}`, query_params: { o: organizationId, p: projectId } });
  }
  async organization(organizationId: string): Promise<void> {
    for (const t of CH_TENANT_TABLES)
      await this.#ch.command({ query: `DELETE FROM ${t} WHERE organization_id = {o:UUID}`, query_params: { o: organizationId } });
  }
}

export interface ChRetentionOptions {
  logsDays: number;
  analyticsDays: number;
  analyticsRollupDays: number;
  metricsDays: number;
  metricsRollupDays: number;
  tracesDays: number;
  tracesRollupDays: number;
  errorsDays: number;
  uptimeDays: number;
  uptimeRollupDays: number;
}

/**
 * Retention as table TTLs, set from the RETENTION_* settings at worker start (whole expired parts are dropped by
 * ClickHouse, the equivalent of dropping a daily PostgreSQL partition). Existing parts are not rewritten when a TTL
 * changes (materialize_ttl_after_modify = 0); expired data then goes at the next merge.
 */
export async function applyClickHouseRetention(ch: ClickHouseClient, o: ChRetentionOptions): Promise<void> {
  const ttl: [string, string][] = [
    ['logs', `toDate(ts) + INTERVAL ${Math.max(1, Math.round(o.logsDays))} DAY`],
    ['log_volume', `toDate(slot) + INTERVAL ${Math.max(1, Math.round(o.logsDays))} DAY`],
    ['analytics_events', `toDate(ts) + INTERVAL ${Math.max(1, Math.round(o.analyticsDays))} DAY`],
    ['analytics_daily', `day + INTERVAL ${Math.max(1, Math.round(o.analyticsRollupDays))} DAY`],
    ...(['metrics_host', 'metrics_container', 'metrics_process', 'app_metrics'] as const).map((t): [string, string] => [t, `toDate(ts) + INTERVAL ${Math.max(1, Math.round(o.metricsDays))} DAY`]),
    ...(['transactions', 'spans'] as const).map((t): [string, string] => [t, `toDate(ts) + INTERVAL ${Math.max(1, Math.round(o.tracesDays))} DAY`]),
    ['uptime_results', `toDate(ts) + INTERVAL ${Math.max(1, Math.round(o.uptimeDays))} DAY`],
    ['uptime_daily', `day + INTERVAL ${Math.max(1, Math.round(o.uptimeRollupDays))} DAY`],
    ['error_events', `toDate(ts) + INTERVAL ${Math.max(1, Math.round(o.errorsDays))} DAY`],
    ['transactions_1h', `toDate(hour) + INTERVAL ${Math.max(1, Math.round(o.tracesRollupDays))} DAY`],
    ...(['metrics_host_1h', 'metrics_container_1h'] as const).map((t): [string, string] => [t, `toDate(hour) + INTERVAL ${Math.max(1, Math.round(o.metricsRollupDays))} DAY`]),
  ];
  for (const [table, expr] of ttl)
    await ch.command({ query: `ALTER TABLE ${table} MODIFY TTL ${expr}`, clickhouse_settings: { materialize_ttl_after_modify: 0 } });
}
