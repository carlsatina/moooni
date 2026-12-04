import type pg from 'pg';
import type { TenantScope } from '../types.ts';
import type { UptimeBucket, UptimeCheckRow, UptimeResult } from '../uptime-types.ts';
import { PgUptimeStore, STEPS } from '../pg/uptime-store.ts';
import { type ClickHouseClient, Params, chTime, iso, nz, rows } from './client.ts';

const DAY = 86_400_000;
/** As the PostgreSQL store (one decimal), with ClickHouse's NaN for empty aggregates mapped to null. */
const num = (v: unknown) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 10) / 10);
const row = (r: Record<string, unknown>): UptimeCheckRow => ({
  ts: iso(r.ts_ms as number),
  ok: Boolean(r.ok),
  statusCode: r.status_code === null || r.status_code === undefined ? null : Number(r.status_code),
  latencyMs: Number(r.latency_ms),
  error: nz(r.error),
});
const COLS = 'toUnixTimestamp64Milli(ts) ts_ms, ok, status_code, latency_ms, error';

/**
 * Check results and daily figures in ClickHouse; confirmed status changes (availability, outages) stay in PostgreSQL
 * via the inherited methods (ADR 0019).
 */
export class ChUptimeStore extends PgUptimeStore {
  readonly #ch: ClickHouseClient;
  constructor(ch: ClickHouseClient, pool: pg.Pool) {
    super(pool);
    this.#ch = ch;
  }

  override async insert(results: UptimeResult[]): Promise<void> {
    if (!results.length) return;
    await this.#ch.insert({
      table: 'uptime_results',
      format: 'JSONEachRow',
      values: results.map((r) => ({
        organization_id: r.organizationId, project_id: r.projectId, monitor_id: r.monitorId, ts: chTime(r.ts.getTime()), ok: r.ok,
        status_code: r.statusCode, latency_ms: Math.max(0, Math.round(r.latencyMs)), error: r.error ?? '', region: r.region ?? '',
      })),
    });
  }

  #scope(scope: TenantScope, p: Params): string {
    return `organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}`;
  }

  override async recent(scope: TenantScope, monitorIds: string[], perMonitor: number): Promise<Map<string, UptimeCheckRow[]>> {
    const out = new Map<string, UptimeCheckRow[]>(monitorIds.map((id) => [id, []]));
    if (!monitorIds.length) return out;
    const p = new Params();
    const r = await rows(this.#ch, `SELECT toString(monitor_id) mid, ${COLS} FROM uptime_results
      WHERE ${this.#scope(scope, p)} AND monitor_id IN ${p.add(monitorIds, 'Array(UUID)')} AND ts > ${p.time(Date.now() - 7 * DAY)}
      ORDER BY monitor_id, ts DESC LIMIT ${Math.max(1, Math.floor(perMonitor))} BY monitor_id`, p);
    for (const x of r) out.get(x.mid as string)?.push(row(x));
    return out;
  }

  override async checks(scope: TenantScope, monitorId: string, from: Date, to: Date, limit: number, failuresOnly = false): Promise<UptimeCheckRow[]> {
    const p = new Params();
    const r = await rows(this.#ch, `SELECT ${COLS} FROM uptime_results WHERE ${this.#scope(scope, p)} AND monitor_id = ${p.add(monitorId, 'UUID')}
      AND ts >= ${p.time(from)} AND ts < ${p.time(to)}${failuresOnly ? ' AND NOT ok' : ''} ORDER BY ts DESC LIMIT ${Math.max(1, Math.floor(limit))}`, p);
    return r.map(row);
  }

  override async series(scope: TenantScope, monitorId: string, from: Date, to: Date, maxPoints = 300) {
    const span = (to.getTime() - from.getTime()) / 1000;
    const step = STEPS.find((s) => span / s <= maxPoints) ?? 86_400;
    const p = new Params();
    const r = await rows(this.#ch, `SELECT intDiv(toUnixTimestamp(ts), ${step}) * ${step} b, count() checks, countIf(NOT ok) failures,
        avgIf(latency_ms, ok) lat, quantileExactInclusiveIf(0.95)(latency_ms, ok) p95
      FROM uptime_results WHERE ${this.#scope(scope, p)} AND monitor_id = ${p.add(monitorId, 'UUID')} AND ts >= ${p.time(from)} AND ts < ${p.time(to)}
      GROUP BY b ORDER BY b`, p);
    const points: UptimeBucket[] = r.map((x) => ({ ts: iso(Number(x.b) * 1000), checks: Number(x.checks), failures: Number(x.failures), latencyAvg: num(x.lat), latencyP95: num(x.p95) }));
    return { stepSeconds: step, points };
  }

  override async resultStats(scope: TenantScope, monitorIds: string[], from: Date, to: Date) {
    const out = new Map<string, { checks: number; failures: number; avg: number | null; p50: number | null; p95: number | null; p99: number | null }>();
    const p = new Params();
    const w = `${this.#scope(scope, p)} AND monitor_id IN ${p.add(monitorIds, 'Array(UUID)')}`;
    if (to.getTime() - from.getTime() <= 31 * DAY) {
      const r = await rows(this.#ch, `SELECT toString(monitor_id) mid, count() checks, countIf(NOT ok) failures, avgIf(latency_ms, ok) a,
          quantilesExactInclusiveIf(0.5, 0.95, 0.99)(latency_ms, ok) q
        FROM uptime_results WHERE ${w} AND ts >= ${p.time(from)} AND ts < ${p.time(to)} GROUP BY monitor_id`, p);
      for (const x of r) {
        const q = (x.q as number[]) ?? [];
        out.set(x.mid as string, { checks: Number(x.checks), failures: Number(x.failures), avg: num(x.a), p50: num(q[0]), p95: num(q[1]), p99: num(q[2]) });
      }
      return out;
    }
    // Longer ranges: check-weighted average of daily figures (approximation, ADR 0014), as on PostgreSQL.
    const ok = '(checks - failures)';
    const wavg = (c: string) => `sumIf(${c} * ${ok}, ${c} IS NOT NULL) / nullIf(sumIf(${ok}, ${c} IS NOT NULL), 0)`;
    const r = await rows(this.#ch, `SELECT toString(monitor_id) mid, sum(checks) checks, sum(failures) failures, ${wavg('latency_avg')} a,
        ${wavg('latency_p50')} p50, ${wavg('latency_p95')} p95
      FROM uptime_daily FINAL WHERE ${w} AND day >= toDate(${p.time(from)}) AND day < toDate(${p.time(to)}) GROUP BY monitor_id`, p);
    for (const x of r) out.set(x.mid as string, { checks: Number(x.checks), failures: Number(x.failures), avg: num(x.a), p50: num(x.p50), p95: num(x.p95), p99: null });
    return out;
  }

  override async rollupDay(day: Date): Promise<void> {
    const start = Math.floor(day.getTime() / DAY) * DAY;
    const p = new Params();
    await this.#ch.command({
      query: `INSERT INTO uptime_daily (organization_id, project_id, monitor_id, day, checks, failures, latency_avg, latency_p50, latency_p95, latency_max, version)
        SELECT organization_id, project_id, monitor_id, toDate(${p.time(start)}), count(), countIf(NOT ok),
          if(countIf(ok) = 0, NULL, avgIf(latency_ms, ok)), if(countIf(ok) = 0, NULL, quantileExactInclusiveIf(0.5)(latency_ms, ok)),
          if(countIf(ok) = 0, NULL, quantileExactInclusiveIf(0.95)(latency_ms, ok)), max(latency_ms), ${p.add(Date.now(), 'UInt64')}
        FROM uptime_results WHERE ts >= ${p.time(start)} AND ts < ${p.time(start + DAY)} GROUP BY organization_id, project_id, monitor_id`,
      query_params: p.values,
    });
  }
}
