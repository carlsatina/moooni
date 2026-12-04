import type pg from 'pg';
import type { UsageRow, UsageStore } from '../types.ts';

/** Usage metering in PostgreSQL (ADR 0026); used by both storage profiles. */
export class PgUsageStore implements UsageStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async increment(rows: UsageRow[]): Promise<void> {
    const r = rows.filter((x) => x.events > 0);
    if (r.length === 0) return;
    await this.#pool.query(
      `INSERT INTO telemetry.usage_daily (organization_id, project_id, day, event_type, events)
       SELECT o, p, d, t, n FROM unnest($1::uuid[], $2::uuid[], $3::date[], $4::text[], $5::bigint[]) AS u(o, p, d, t, n)
       ON CONFLICT (organization_id, day, project_id, event_type)
       DO UPDATE SET events = telemetry.usage_daily.events + EXCLUDED.events`,
      [r.map((x) => x.organizationId), r.map((x) => x.projectId), r.map((x) => x.day), r.map((x) => x.eventType), r.map((x) => x.events)],
    );
  }

  async totals(organizationIds: string[], fromDay: string, toDay: string): Promise<Map<string, number>> {
    if (organizationIds.length === 0) return new Map();
    const { rows } = await this.#pool.query<{ organization_id: string; events: string }>(
      `SELECT organization_id, sum(events)::bigint AS events FROM telemetry.usage_daily
       WHERE organization_id = ANY($1::uuid[]) AND day >= $2::date AND day <= $3::date GROUP BY organization_id`,
      [organizationIds, fromDay, toDay],
    );
    return new Map(rows.map((r) => [r.organization_id, Number(r.events)]));
  }

  async daily(organizationId: string, fromDay: string, toDay: string): Promise<UsageRow[]> {
    const { rows } = await this.#pool.query<{ project_id: string; day: string; event_type: string; events: string }>(
      `SELECT project_id, to_char(day, 'YYYY-MM-DD') AS day, event_type, events FROM telemetry.usage_daily
       WHERE organization_id = $1 AND day >= $2::date AND day <= $3::date ORDER BY day, project_id, event_type`,
      [organizationId, fromDay, toDay],
    );
    return rows.map((r) => ({ organizationId, projectId: r.project_id, day: r.day, eventType: r.event_type, events: Number(r.events) }));
  }

  async byOrganization(fromDay: string, toDay: string): Promise<{ organizationId: string; eventType: string; events: number }[]> {
    const { rows } = await this.#pool.query<{ organization_id: string; event_type: string; events: string }>(
      `SELECT organization_id, event_type, sum(events)::bigint AS events FROM telemetry.usage_daily
       WHERE day >= $1::date AND day <= $2::date GROUP BY organization_id, event_type ORDER BY organization_id, event_type`,
      [fromDay, toDay],
    );
    return rows.map((r) => ({ organizationId: r.organization_id, eventType: r.event_type, events: Number(r.events) }));
  }
}
