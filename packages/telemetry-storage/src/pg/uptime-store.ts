import type pg from 'pg';
import type { TenantScope } from '../types.ts';
import type { Availability, DailyUptime, Interval, Outage, UptimeBucket, UptimeCheckRow, UptimeResult, UptimeStore } from '../uptime-types.ts';

const DAY = 86_400_000;
export const STEPS = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400];
const row = (r: Record<string, unknown>): UptimeCheckRow => ({
  ts: (r.ts as Date).toISOString(),
  ok: r.ok as boolean,
  statusCode: (r.status_code as number | null) ?? null,
  latencyMs: r.latency_ms as number,
  error: (r.error as string | null) ?? null,
});
export const num = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);

/** Length of `iv` not covered by `minus` (both lists of [from, to) in ms). */
export function subtractIntervals(iv: [number, number][], minus: [number, number][]): [number, number][] {
  let out = iv;
  for (const [ma, mb] of minus) {
    const next: [number, number][] = [];
    for (const [a, b] of out) {
      if (mb <= a || ma >= b) next.push([a, b]);
      else {
        if (ma > a) next.push([a, ma]);
        if (mb < b) next.push([mb, b]);
      }
    }
    out = next;
  }
  return out;
}
const total = (iv: [number, number][]) => iv.reduce((n, [a, b]) => n + Math.max(0, b - a), 0);

export class PgUptimeStore implements UptimeStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async insert(results: UptimeResult[]): Promise<void> {
    if (!results.length) return;
    await this.#pool.query(
      `INSERT INTO telemetry.uptime_results (organization_id, project_id, monitor_id, ts, ok, status_code, latency_ms, error, region)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[], $5::bool[], $6::smallint[], $7::int[], $8::text[], $9::text[])`,
      [
        results.map((r) => r.organizationId),
        results.map((r) => r.projectId),
        results.map((r) => r.monitorId),
        results.map((r) => r.ts.toISOString()),
        results.map((r) => r.ok),
        results.map((r) => r.statusCode),
        results.map((r) => r.latencyMs),
        results.map((r) => r.error),
        results.map((r) => r.region ?? ''),
      ],
    );
  }

  async recordStatus(scope: TenantScope, monitorId: string, ts: Date, status: string, error: string | null): Promise<void> {
    await this.#pool.query(
      `INSERT INTO telemetry.uptime_state_changes (organization_id, project_id, monitor_id, ts, status, error) VALUES ($1, $2, $3, $4, $5, $6)`,
      [scope.organizationId, scope.projectId, monitorId, ts, status, error],
    );
  }

  async recent(scope: TenantScope, monitorIds: string[], perMonitor: number): Promise<Map<string, UptimeCheckRow[]>> {
    const out = new Map<string, UptimeCheckRow[]>(monitorIds.map((id) => [id, []]));
    if (!monitorIds.length) return out;
    const { rows } = await this.#pool.query(
      `SELECT m.id AS monitor_id, r.* FROM unnest($3::uuid[]) AS m(id)
       CROSS JOIN LATERAL (SELECT ts, ok, status_code, latency_ms, error FROM telemetry.uptime_results
                           WHERE monitor_id = m.id AND organization_id = $1 AND project_id = $2 AND ts > now() - interval '7 days'
                           ORDER BY ts DESC LIMIT $4) r`,
      [scope.organizationId, scope.projectId, monitorIds, perMonitor],
    );
    for (const r of rows) out.get(r.monitor_id)!.push(row(r));
    return out;
  }

  async checks(scope: TenantScope, monitorId: string, from: Date, to: Date, limit: number, failuresOnly = false): Promise<UptimeCheckRow[]> {
    const { rows } = await this.#pool.query(
      `SELECT ts, ok, status_code, latency_ms, error FROM telemetry.uptime_results
       WHERE organization_id = $1 AND project_id = $2 AND monitor_id = $3 AND ts >= $4 AND ts < $5 AND (NOT $7 OR NOT ok) ORDER BY ts DESC LIMIT $6`,
      [scope.organizationId, scope.projectId, monitorId, from, to, limit, failuresOnly],
    );
    return rows.map(row);
  }

  async series(scope: TenantScope, monitorId: string, from: Date, to: Date, maxPoints = 300) {
    const span = (to.getTime() - from.getTime()) / 1000;
    const step = STEPS.find((s) => span / s <= maxPoints) ?? 86_400;
    const bucket = `to_timestamp(floor(extract(epoch FROM ts) / ${step}) * ${step})`;
    const { rows } = await this.#pool.query(
      `SELECT ${bucket} b, count(*)::int checks, count(*) FILTER (WHERE NOT ok)::int failures, avg(latency_ms) FILTER (WHERE ok) lat,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ok) p95
       FROM telemetry.uptime_results WHERE organization_id = $1 AND project_id = $2 AND monitor_id = $3 AND ts >= $4 AND ts < $5
       GROUP BY 1 ORDER BY 1`,
      [scope.organizationId, scope.projectId, monitorId, from, to],
    );
    const points: UptimeBucket[] = rows.map((r) => ({ ts: (r.b as Date).toISOString(), checks: r.checks, failures: r.failures, latencyAvg: num(r.lat), latencyP95: num(r.p95) }));
    return { stepSeconds: step, points };
  }

  async #statusIntervals(scope: TenantScope, monitorIds: string[], from: Date, to: Date) {
    // Status at `from` (last change before it) plus every change inside the range.
    const { rows } = await this.#pool.query(
      `SELECT monitor_id, ts, status, error FROM (
         SELECT DISTINCT ON (monitor_id) monitor_id, ts, status, error FROM telemetry.uptime_state_changes
         WHERE organization_id = $1 AND project_id = $2 AND monitor_id = ANY($3) AND ts < $4 ORDER BY monitor_id, ts DESC) before
       UNION ALL
       SELECT monitor_id, ts, status, error FROM telemetry.uptime_state_changes
       WHERE organization_id = $1 AND project_id = $2 AND monitor_id = ANY($3) AND ts >= $4 AND ts < $5
       ORDER BY monitor_id, ts`,
      [scope.organizationId, scope.projectId, monitorIds, from, to],
    );
    const end = Math.min(to.getTime(), Date.now());
    const by = new Map<string, { status: string; a: number; b: number; error: string | null }[]>();
    const grouped = new Map<string, { ts: number; status: string; error: string | null }[]>();
    for (const r of rows) {
      const list = grouped.get(r.monitor_id) ?? [];
      list.push({ ts: (r.ts as Date).getTime(), status: r.status, error: r.error });
      grouped.set(r.monitor_id, list);
    }
    for (const [id, list] of grouped) {
      const iv = list.map((c, i) => ({ status: c.status, error: c.error, a: Math.max(c.ts, from.getTime()), b: Math.min(list[i + 1]?.ts ?? end, end) }));
      by.set(id, iv.filter((x) => x.b > x.a));
    }
    return by;
  }

  async availability(scope: TenantScope, monitorIds: string[], from: Date, to: Date, maintenance = new Map<string, Interval[]>()): Promise<Availability[]> {
    if (!monitorIds.length) return [];
    const [intervals, stats] = await Promise.all([
      this.#statusIntervals(scope, monitorIds, from, to),
      this.resultStats(scope, monitorIds, from, to),
    ]);
    return monitorIds.map((id) => {
      const iv = intervals.get(id) ?? [];
      const maint: [number, number][] = (maintenance.get(id) ?? []).map((m) => [m.from.getTime(), m.to.getTime()]);
      const observed = subtractIntervals(iv.filter((x) => x.status !== 'paused').map((x) => [x.a, x.b]), maint);
      const down = subtractIntervals(iv.filter((x) => x.status === 'down').map((x) => [x.a, x.b]), maint);
      const obs = total(observed);
      const dn = total(down);
      const st = stats.get(id);
      return {
        monitorId: id,
        uptimePct: obs > 0 ? Math.round(((obs - dn) / obs) * 1e6) / 1e4 : null,
        downtimeSec: Math.round(dn / 1000),
        observedSec: Math.round(obs / 1000),
        outages: iv.filter((x) => x.status === 'down').length,
        checks: st?.checks ?? 0,
        failures: st?.failures ?? 0,
        latencyAvg: st?.avg ?? null,
        latencyP50: st?.p50 ?? null,
        latencyP95: st?.p95 ?? null,
        latencyP99: st?.p99 ?? null,
      };
    });
  }

  /**
   * Check counts and latency percentiles. Ranges up to 31 days read raw checks (exact); longer ranges combine daily
   * rows (check-weighted average of daily percentiles — an approximation, documented in ADR 0014).
   */
  /** Overridden by ChUptimeStore (check results in ClickHouse). */
  async resultStats(scope: TenantScope, monitorIds: string[], from: Date, to: Date) {
    const out = new Map<string, { checks: number; failures: number; avg: number | null; p50: number | null; p95: number | null; p99: number | null }>();
    if (to.getTime() - from.getTime() <= 31 * DAY) {
      const { rows } = await this.#pool.query(
        `SELECT monitor_id, count(*)::int checks, count(*) FILTER (WHERE NOT ok)::int failures, avg(latency_ms) FILTER (WHERE ok) avg,
                percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ok) p
         FROM telemetry.uptime_results WHERE organization_id = $1 AND project_id = $2 AND monitor_id = ANY($3) AND ts >= $4 AND ts < $5
         GROUP BY monitor_id`,
        [scope.organizationId, scope.projectId, monitorIds, from, to],
      );
      for (const r of rows) out.set(r.monitor_id, { checks: r.checks, failures: r.failures, avg: num(r.avg), p50: num(r.p?.[0]), p95: num(r.p?.[1]), p99: num(r.p?.[2]) });
      return out;
    }
    const { rows } = await this.#pool.query(
      `SELECT monitor_id, sum(checks)::int checks, sum(failures)::int failures,
              sum(latency_avg * (checks - failures)) / nullif(sum(checks - failures), 0) avg,
              sum(latency_p50 * (checks - failures)) / nullif(sum(checks - failures), 0) p50,
              sum(latency_p95 * (checks - failures)) / nullif(sum(checks - failures), 0) p95, max(latency_max) mx
       FROM telemetry.uptime_daily WHERE organization_id = $1 AND project_id = $2 AND monitor_id = ANY($3) AND day >= $4::date AND day < $5::date
       GROUP BY monitor_id`,
      [scope.organizationId, scope.projectId, monitorIds, from, to],
    );
    for (const r of rows) out.set(r.monitor_id, { checks: r.checks, failures: r.failures, avg: num(r.avg), p50: num(r.p50), p95: num(r.p95), p99: null });
    return out;
  }

  async dailyUptime(scope: TenantScope, monitorIds: string[], fromDay: Date, maintenance = new Map<string, Interval[]>()): Promise<Map<string, DailyUptime[]>> {
    const out = new Map<string, DailyUptime[]>();
    if (!monitorIds.length) return out;
    const start = Math.floor(fromDay.getTime() / DAY) * DAY;
    const now = Date.now();
    const intervals = await this.#statusIntervals(scope, monitorIds, new Date(start), new Date(now));
    for (const id of monitorIds) {
      const iv = intervals.get(id) ?? [];
      const maint: [number, number][] = (maintenance.get(id) ?? []).map((m) => [m.from.getTime(), m.to.getTime()]);
      const observed = subtractIntervals(iv.filter((x) => x.status !== 'paused').map((x) => [x.a, x.b]), maint);
      const down = subtractIntervals(iv.filter((x) => x.status === 'down').map((x) => [x.a, x.b]), maint);
      const days: DailyUptime[] = [];
      for (let d = start; d <= now; d += DAY) {
        const clip = (list: [number, number][]) => list.map(([a, b]): [number, number] => [Math.max(a, d), Math.min(b, d + DAY)]).filter(([a, b]) => b > a);
        const obs = total(clip(observed));
        const dn = total(clip(down));
        days.push({
          day: new Date(d).toISOString().slice(0, 10),
          uptimePct: obs > 0 ? Math.round(((obs - dn) / obs) * 1e6) / 1e4 : null,
          downtimeSec: Math.round(dn / 1000),
          observedSec: Math.round(obs / 1000),
          // Outages that began this day (one under way at the start of the range counts on the first day).
          outages: iv.filter((x) => x.status === 'down' && x.a >= d && x.a < d + DAY).length,
        });
      }
      out.set(id, days);
    }
    return out;
  }

  async outages(scope: TenantScope, monitorId: string, from: Date, to: Date): Promise<Outage[]> {
    const iv = (await this.#statusIntervals(scope, [monitorId], from, to)).get(monitorId) ?? [];
    const now = Date.now();
    return iv
      .filter((x) => x.status === 'down')
      .map((x) => {
        const open = x.b >= Math.min(to.getTime(), now) && to.getTime() >= now;
        return { from: new Date(x.a).toISOString(), to: open ? null : new Date(x.b).toISOString(), durationSec: Math.round((x.b - x.a) / 1000), error: x.error };
      })
      .reverse();
  }

  async rollupDay(day: Date): Promise<void> {
    const from = new Date(Math.floor(day.getTime() / DAY) * DAY);
    await this.#pool.query(
      `INSERT INTO telemetry.uptime_daily (organization_id, project_id, monitor_id, day, checks, failures, latency_avg, latency_p50, latency_p95, latency_max)
       SELECT organization_id, project_id, monitor_id, $1::date, count(*), count(*) FILTER (WHERE NOT ok), avg(latency_ms) FILTER (WHERE ok),
              percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ok),
              percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ok), max(latency_ms)
       FROM telemetry.uptime_results WHERE ts >= $1 AND ts < $2 GROUP BY organization_id, project_id, monitor_id
       ON CONFLICT (monitor_id, day) DO UPDATE SET checks = excluded.checks, failures = excluded.failures, latency_avg = excluded.latency_avg,
         latency_p50 = excluded.latency_p50, latency_p95 = excluded.latency_p95, latency_max = excluded.latency_max`,
      [from, new Date(from.getTime() + DAY)],
    );
  }
}
