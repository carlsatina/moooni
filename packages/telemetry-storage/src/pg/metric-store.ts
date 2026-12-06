import type pg from 'pg';
import type { ContainerMetricData, HostMetricData, NormalizedEvent, ProcessMetricData } from '@moooni/telemetry-schema';
import type { TenantScope } from '../types.ts';
import type { ContainerLatest, ContainerPoint, HostLatest, HostPoint, MetricStore, ProcessInstance, ProcessPoint, ProcessQuery, Series } from '../metric-types.ts';
import { seriesKey, type AppMetricInfo, type AppMetricRow, type AppMetricSeriesInfo, type AppMetricType } from '../app-metrics.ts';
import type { OtelMetricData } from '@moooni/telemetry-schema';

const HOUR = 3_600_000;
const STEPS = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400];
export const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
/** Integer columns: the protocol allows any JSON number (e.g. averaged byte counts), the columns hold integers. */
export const int = (v: number | null | undefined) => (v === null || v === undefined ? null : Math.round(v));
const g = (r: Record<string, unknown>, k: string) => (r[k] as number | null | undefined) ?? null;

export function pickStep(from: Date, to: Date, maxPoints: number): number {
  const span = (to.getTime() - from.getTime()) / 1000;
  return STEPS.find((s) => span / s <= maxPoints) ?? 86_400;
}

/**
 * Raw samples for the recent past, hourly rollups for older hours (ADR 0013). Hours that ended less than an hour
 * ago may not be rolled up yet, so they are always read raw.
 */
export function plan(from: Date, to: Date, step: number): { rollup: [Date, Date] | null; raw: [Date, Date] | null } {
  if (step < 3600) return { rollup: null, raw: [from, to] };
  const rolledUntil = Math.floor(Date.now() / HOUR) * HOUR - HOUR;
  const a = Math.ceil(from.getTime() / HOUR) * HOUR;
  const b = Math.min(to.getTime(), rolledUntil);
  if (a >= b) return { rollup: null, raw: [from, to] };
  // Bucket alignment: buckets are multiples of step from the epoch, which are whole hours; [from, a) is < 1 h and
  // falls in the first bucket — read it raw only if it exists.
  return { rollup: [new Date(a), new Date(b)], raw: b < to.getTime() ? [new Date(b), to] : null };
}

/** Rows of telemetry.app_metrics for one `otel` METRIC event, in the column order of the insert (ADR 0046). */
export function appMetricRows(e: NormalizedEvent): unknown[][] {
  const d = e.data as unknown as OtelMetricData;
  const service = e.service ?? '';
  const environment = e.environment ?? '';
  const host = e.hostId ?? '';
  return d.points.map((p) => [
    e.organizationId, e.projectId, e.eventId, new Date(p.t).toISOString(), p.start === undefined ? null : new Date(p.start).toISOString(),
    d.name, d.type, d.temporality ?? '', d.monotonic ?? false, d.unit, service, environment, host,
    seriesKey(d.name, service, environment, host, p.attrs), JSON.stringify(p.attrs),
    p.value ?? null, p.count ?? null, p.sum ?? null, p.min ?? null, p.max ?? null,
    p.bounds ? JSON.stringify(p.bounds) : null, p.buckets ? JSON.stringify(p.buckets) : null,
  ]);
}

export class PgMetricStore implements MetricStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    const host: unknown[][] = Array.from({ length: 27 }, () => []);
    const ctr: unknown[][] = Array.from({ length: 16 }, () => []);
    const proc: unknown[][] = Array.from({ length: 25 }, () => []);
    const app: unknown[][] = Array.from({ length: 22 }, () => []);
    for (const e of events) {
      if ((e.data as { kind?: string }).kind === 'otel') {
        for (const r of appMetricRows(e)) r.forEach((v, i) => app[i]!.push(v));
        continue;
      }
      const d = e.data as unknown as HostMetricData | ContainerMetricData | ProcessMetricData;
      const ts = new Date(e.ts).toISOString();
      if (d.kind === 'host') {
        const row = [
          e.organizationId, e.projectId, e.hostId, e.eventId, ts,
          d.cpu?.usage_pct ?? null, d.cpu?.user_pct ?? null, d.cpu?.system_pct ?? null, d.cpu?.iowait_pct ?? null, d.cpu?.steal_pct ?? null, int(d.cpu?.cores),
          d.load?.l1 ?? null, d.load?.l5 ?? null, d.load?.l15 ?? null,
          int(d.mem?.total), int(d.mem?.used), d.mem?.used_pct ?? null, int(d.mem?.swap_total), int(d.mem?.swap_used),
          d.disks.length ? Math.max(...d.disks.map((x) => x.used_pct)) : null,
          d.disk_io.length ? sum(d.disk_io.map((x) => x.read_bps)) : null,
          d.disk_io.length ? sum(d.disk_io.map((x) => x.write_bps)) : null,
          d.net.length ? sum(d.net.map((x) => x.rx_bps)) : null,
          d.net.length ? sum(d.net.map((x) => x.tx_bps)) : null,
          Math.round(d.processes), Math.round(d.uptime_sec),
          JSON.stringify({ disks: d.disks, disk_io: d.disk_io, net: d.net, temps: d.temps ?? [] }),
        ];
        row.forEach((v, i) => host[i]!.push(v));
      } else if (d.kind === 'process') {
        const row = [
          e.organizationId, e.projectId, e.applicationId, e.environment ?? '', e.service ?? '', e.hostId, d.pid, e.eventId, ts,
          d.runtime, d.runtime_version, e.release, Math.round(d.uptime_sec), d.cpu_pct, Math.round(d.rss), Math.round(d.heap_used),
          Math.round(d.heap_total), d.external === undefined ? null : Math.round(d.external),
          d.event_loop?.p50_ms ?? null, d.event_loop?.p99_ms ?? null, d.event_loop?.max_ms ?? null, d.event_loop?.utilization ?? null,
          d.gc ? Math.round(d.gc.count) : null, d.gc?.pause_ms ?? null, d.active_handles === undefined ? null : Math.round(d.active_handles),
        ];
        row.forEach((v, i) => proc[i]!.push(v));
      } else if (d.kind === 'containers') {
        for (const c of d.containers) {
          const row = [
            e.organizationId, e.projectId, e.hostId, c.id, e.eventId, ts, c.name, c.state,
            c.cpu_pct, Math.round(c.mem_used), Math.round(c.mem_limit), c.mem_pct, c.net_rx_bps, c.net_tx_bps, c.blk_read_bps, c.blk_write_bps,
          ];
          row.forEach((v, i) => ctr[i]!.push(v));
        }
      }
    }
    const stored = new Set<string>();
    if (host[0]!.length) {
      const { rows } = await this.#pool.query<{ event_id: string }>(
        `INSERT INTO telemetry.metrics_host (organization_id, project_id, host_id, event_id, ts, cpu_pct, cpu_user, cpu_system,
           cpu_iowait, cpu_steal, cores, load1, load5, load15, mem_total, mem_used, mem_pct, swap_total, swap_used, disk_used_pct,
           disk_read_bps, disk_write_bps, net_rx_bps, net_tx_bps, processes, uptime_sec, details)
         SELECT a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18, a19, a20, a21, a22, a23, a24, a25, a26, a27::jsonb
         FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::uuid[], $5::timestamptz[], $6::real[], $7::real[], $8::real[], $9::real[],
           $10::real[], $11::smallint[], $12::real[], $13::real[], $14::real[], $15::bigint[], $16::bigint[], $17::real[], $18::bigint[],
           $19::bigint[], $20::real[], $21::real[], $22::real[], $23::real[], $24::real[], $25::int[], $26::bigint[], $27::text[])
           AS t(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18, a19, a20, a21, a22, a23, a24, a25, a26, a27)
         ON CONFLICT DO NOTHING RETURNING event_id`,
        host,
      );
      rows.forEach((r) => stored.add(r.event_id));
    }
    if (ctr[0]!.length) {
      const { rows } = await this.#pool.query<{ event_id: string }>(
        `INSERT INTO telemetry.metrics_container (organization_id, project_id, host_id, container_id, event_id, ts, name, state, cpu_pct,
           mem_used, mem_limit, mem_pct, net_rx_bps, net_tx_bps, blk_read_bps, blk_write_bps)
         SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::uuid[], $6::timestamptz[], $7::text[], $8::text[],
           $9::real[], $10::bigint[], $11::bigint[], $12::real[], $13::real[], $14::real[], $15::real[], $16::real[])
         ON CONFLICT DO NOTHING RETURNING event_id`,
        ctr,
      );
      rows.forEach((r) => stored.add(r.event_id));
    }
    if (proc[0]!.length) {
      const { rows } = await this.#pool.query<{ event_id: string }>(
        `INSERT INTO telemetry.metrics_process (organization_id, project_id, application_id, environment, service, host_id, pid, event_id, ts,
           runtime, runtime_version, release, uptime_sec, cpu_pct, rss, heap_used, heap_total, external, el_p50, el_p99, el_max, el_util,
           gc_count, gc_pause_ms, handles)
         SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::int[], $8::uuid[], $9::timestamptz[],
           $10::text[], $11::text[], $12::text[], $13::bigint[], $14::real[], $15::bigint[], $16::bigint[], $17::bigint[], $18::bigint[],
           $19::real[], $20::real[], $21::real[], $22::real[], $23::int[], $24::real[], $25::int[])
         ON CONFLICT DO NOTHING RETURNING event_id`,
        proc,
      );
      for (const r of rows) stored.add(r.event_id);
    }
    if (app[0]!.length) {
      const { rows } = await this.#pool.query<{ event_id: string }>(
        `INSERT INTO telemetry.app_metrics (organization_id, project_id, event_id, ts, start_ts, name, type, temporality, monotonic, unit,
           service, environment, host_id, series, attributes, value, count, sum, min, max, bounds, buckets)
         SELECT a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15::jsonb, a16, a17, a18, a19, a20, a21::jsonb, a22::jsonb
         FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[], $5::timestamptz[], $6::text[], $7::text[], $8::text[], $9::bool[],
           $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::float8[], $17::float8[], $18::float8[], $19::float8[],
           $20::float8[], $21::text[], $22::text[])
           AS t(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18, a19, a20, a21, a22)
         ON CONFLICT DO NOTHING RETURNING event_id`,
        app,
      );
      for (const r of rows) stored.add(r.event_id);
    }
    return stored.size;
  }

  // ---------- application metrics from OpenTelemetry (ADR 0046) ----------
  async appMetrics(scope: TenantScope, from: Date, to: Date): Promise<AppMetricInfo[]> {
    const { rows } = await this.#pool.query(
      `SELECT name, (array_agg(type ORDER BY ts DESC))[1] AS type, (array_agg(unit ORDER BY ts DESC))[1] AS unit,
              (array_agg(temporality ORDER BY ts DESC))[1] AS temporality, (array_agg(monotonic ORDER BY ts DESC))[1] AS monotonic,
              count(DISTINCT series)::int AS series, array_agg(DISTINCT service) AS services, max(ts) AS last
       FROM telemetry.app_metrics WHERE organization_id = $1 AND project_id = $2 AND ts >= $3 AND ts < $4
       GROUP BY name ORDER BY name LIMIT 1000`,
      [scope.organizationId, scope.projectId, from, to],
    );
    return rows.map((r) => ({
      name: r.name,
      type: r.type as AppMetricType,
      temporality: r.temporality,
      monotonic: r.monotonic,
      unit: r.unit,
      series: r.series,
      services: (r.services as string[]).filter(Boolean).sort(),
      lastSeen: (r.last as Date).toISOString(),
    }));
  }

  async appMetricSeries(scope: TenantScope, name: string, from: Date, to: Date, limit: number): Promise<AppMetricSeriesInfo[]> {
    const { rows } = await this.#pool.query(
      `SELECT DISTINCT ON (series) series, service, environment, host_id, attributes
       FROM telemetry.app_metrics WHERE organization_id = $1 AND project_id = $2 AND name = $3 AND ts >= $4 AND ts < $5
       ORDER BY series LIMIT $6`,
      [scope.organizationId, scope.projectId, name, from, to, limit],
    );
    return rows.map((r) => ({ series: r.series, service: r.service, environment: r.environment, hostId: r.host_id, attributes: r.attributes }));
  }

  async appMetricPoints(scope: TenantScope, name: string, series: string[], from: Date, to: Date, limit: number): Promise<AppMetricRow[]> {
    if (!series.length) return [];
    const { rows } = await this.#pool.query(
      `SELECT series, ts, start_ts, type, temporality, monotonic, value, count, sum, min, max, bounds, buckets
       FROM telemetry.app_metrics WHERE organization_id = $1 AND project_id = $2 AND name = $3 AND series = ANY($4) AND ts >= $5 AND ts < $6
       ORDER BY series, ts LIMIT $7`,
      [scope.organizationId, scope.projectId, name, series, from, to, limit],
    );
    return rows.map((r) => ({
      series: r.series,
      ts: (r.ts as Date).getTime(),
      start: r.start_ts ? (r.start_ts as Date).getTime() : null,
      type: r.type,
      temporality: r.temporality,
      monotonic: r.monotonic,
      value: r.value,
      count: r.count,
      sum: r.sum,
      min: r.min,
      max: r.max,
      bounds: r.bounds,
      buckets: r.buckets,
    }));
  }

  // ---------- application processes (ADR 0017) ----------
  #processWhere(q: ProcessQuery, params: unknown[]): string {
    params.push(q.organizationId, q.projectId, q.from, q.to);
    let w = `organization_id = $1 AND project_id = $2 AND ts >= $3 AND ts < $4`;
    if (q.service !== undefined) {
      params.push(q.service);
      w += ` AND service = $${params.length}`;
    }
    if (q.environment) {
      params.push(q.environment);
      w += ` AND environment = $${params.length}`;
    }
    return w;
  }

  async processInstances(q: ProcessQuery, limit = 200): Promise<ProcessInstance[]> {
    const params: unknown[] = [];
    const { rows } = await this.#pool.query(
      `SELECT DISTINCT ON (service, environment, host_id, pid) *, min(ts) OVER (PARTITION BY service, environment, host_id, pid) first_ts
       FROM telemetry.metrics_process WHERE ${this.#processWhere(q, params)}
       ORDER BY service, environment, host_id, pid, ts DESC`,
      params,
    );
    return rows
      .map((r) => ({
        service: r.service as string,
        environment: r.environment as string,
        hostId: r.host_id as string,
        pid: r.pid as number,
        runtime: r.runtime as string,
        runtimeVersion: r.runtime_version as string,
        release: (r.release as string | null) ?? null,
        firstSeen: (r.first_ts as Date).toISOString(),
        lastSeen: (r.ts as Date).toISOString(),
        uptimeSec: num(r.uptime_sec),
        cpuPct: num(r.cpu_pct),
        rss: num(r.rss),
        heapUsed: num(r.heap_used),
        heapTotal: num(r.heap_total),
        eventLoopP99Ms: num(r.el_p99),
        eventLoopUtilization: num(r.el_util),
      }))
      .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
      .slice(0, limit);
  }

  async processServices(q: ProcessQuery): Promise<{ service: string; instances: number; lastSeen: string }[]> {
    const params: unknown[] = [];
    const { rows } = await this.#pool.query(
      `SELECT service, count(DISTINCT (host_id, pid))::int n, max(ts) last FROM telemetry.metrics_process
       WHERE ${this.#processWhere({ ...q, service: undefined }, params)} GROUP BY service ORDER BY service`,
      params,
    );
    return rows.map((r) => ({ service: r.service as string, instances: r.n as number, lastSeen: (r.last as Date).toISOString() }));
  }

  async processSeries(q: ProcessQuery, maxPoints = 300): Promise<{ stepSeconds: number; points: ProcessPoint[] }> {
    const step = Math.max(60, pickStep(q.from, q.to, maxPoints));
    const params: unknown[] = [];
    // gc_pause_ms is the pause time since the previous sample; per minute = sum / (processes x minutes in the bucket).
    const { rows } = await this.#pool.query(
      `SELECT to_timestamp(floor(extract(epoch FROM ts) / ${step}) * ${step}) b, count(DISTINCT (host_id, pid))::int n,
              avg(cpu_pct) cpu, max(cpu_pct) cpu_max, avg(rss) rss, max(rss) rss_max, avg(heap_used) heap, avg(heap_total) heap_total,
              avg(el_p99) el_p99, max(el_max) el_max, avg(el_util) el_util, sum(gc_pause_ms) gc
       FROM telemetry.metrics_process WHERE ${this.#processWhere(q, params)} GROUP BY 1 ORDER BY 1`,
      params,
    );
    const by = new Map(rows.map((r) => [(r.b as Date).getTime(), r]));
    const points: ProcessPoint[] = [];
    const ms = step * 1000;
    for (let t = Math.floor(q.from.getTime() / ms) * ms; t < q.to.getTime(); t += ms) {
      const r = by.get(t);
      const n = (r?.n as number | undefined) ?? 0;
      points.push({
        ts: new Date(t).toISOString(),
        instances: n,
        cpu: r ? num(r.cpu) : null,
        cpuMax: r ? num(r.cpu_max) : null,
        rss: r ? num(r.rss) : null,
        rssMax: r ? num(r.rss_max) : null,
        heapUsed: r ? num(r.heap) : null,
        heapTotal: r ? num(r.heap_total) : null,
        eventLoopP99: r ? num(r.el_p99) : null,
        eventLoopMax: r ? num(r.el_max) : null,
        eventLoopUtilization: r ? num(r.el_util) : null,
        gcPauseMsPerMin: r && r.gc !== null && n ? Number(r.gc) / n / (step / 60) : null,
      });
    }
    return { stepSeconds: step, points };
  }

  async latestHosts(scope: TenantScope, hostIds?: string[]): Promise<Map<string, HostLatest>> {
    const { rows } = await this.#pool.query(
      `SELECT DISTINCT ON (host_id) * FROM telemetry.metrics_host
       WHERE organization_id = $1 AND project_id = $2 AND ts > now() - interval '15 minutes' AND ts <= now() + interval '5 minutes'
         AND ($3::text[] IS NULL OR host_id = ANY($3))
       ORDER BY host_id, ts DESC`,
      [scope.organizationId, scope.projectId, hostIds ?? null],
    );
    return new Map(
      rows.map((r) => [
        r.host_id as string,
        {
          hostId: r.host_id,
          ts: (r.ts as Date).toISOString(),
          cpuPct: num(r.cpu_pct),
          memPct: num(r.mem_pct),
          memUsed: num(r.mem_used),
          memTotal: num(r.mem_total),
          load1: num(r.load1),
          load5: num(r.load5),
          load15: num(r.load15),
          diskUsedPct: num(r.disk_used_pct),
          netRxBps: num(r.net_rx_bps),
          netTxBps: num(r.net_tx_bps),
          cores: num(r.cores),
          processes: num(r.processes),
          uptimeSec: num(r.uptime_sec),
          details: r.details,
        },
      ]),
    );
  }

  async hostSeries(scope: TenantScope, hostId: string, from: Date, to: Date, maxPoints = 300): Promise<Series<HostPoint>> {
    const step = pickStep(from, to, maxPoints);
    const p = plan(from, to, step);
    const bucket = (col: string) => `to_timestamp(floor(extract(epoch FROM ${col}) / ${step}) * ${step})`;
    const parts: Promise<pg.QueryResult>[] = [];
    if (p.rollup)
      parts.push(
        this.#pool.query(
          `SELECT ${bucket('hour')} b, sum(samples)::int n, sum(cpu_avg * samples) / nullif(sum(samples), 0) cpu, max(cpu_max) cpu_max,
                  sum(mem_pct_avg * samples) / nullif(sum(samples), 0) mem, max(mem_pct_max) mem_max,
                  sum(load1_avg * samples) / nullif(sum(samples), 0) load1, max(disk_used_pct_max) disk,
                  sum(disk_read_avg * samples) / nullif(sum(samples), 0) rd, sum(disk_write_avg * samples) / nullif(sum(samples), 0) wr,
                  sum(net_rx_avg * samples) / nullif(sum(samples), 0) rx, sum(net_tx_avg * samples) / nullif(sum(samples), 0) tx
           FROM telemetry.metrics_host_1h WHERE organization_id = $1 AND project_id = $2 AND host_id = $3 AND hour >= $4 AND hour < $5
           GROUP BY 1`,
          [scope.organizationId, scope.projectId, hostId, p.rollup[0], p.rollup[1]],
        ),
      );
    if (p.raw)
      parts.push(
        this.#pool.query(
          `SELECT ${bucket('ts')} b, count(*)::int n, avg(cpu_pct) cpu, max(cpu_pct) cpu_max, avg(mem_pct) mem, max(mem_pct) mem_max,
                  avg(load1) load1, max(disk_used_pct) disk, avg(disk_read_bps) rd, avg(disk_write_bps) wr, avg(net_rx_bps) rx, avg(net_tx_bps) tx
           FROM telemetry.metrics_host WHERE organization_id = $1 AND project_id = $2 AND host_id = $3 AND ts >= $4 AND ts < $5
           GROUP BY 1`,
          [scope.organizationId, scope.projectId, hostId, p.raw[0], p.raw[1]],
        ),
      );
    const merged = mergeBuckets((await Promise.all(parts)).flatMap((r) => r.rows), ['cpu', 'mem', 'load1', 'rd', 'wr', 'rx', 'tx'], ['cpu_max', 'mem_max', 'disk']);
    return {
      stepSeconds: step,
      source: p.rollup && p.raw ? 'hybrid' : p.rollup ? 'rollup' : 'raw',
      points: merged.map((r) => ({
        ts: r.ts,
        cpu: g(r, 'cpu'), cpuMax: g(r, 'cpu_max'), memPct: g(r, 'mem'), memPctMax: g(r, 'mem_max'), load1: g(r, 'load1'), diskUsedPct: g(r, 'disk'),
        diskReadBps: g(r, 'rd'), diskWriteBps: g(r, 'wr'), netRxBps: g(r, 'rx'), netTxBps: g(r, 'tx'),
      })),
    };
  }

  async latestContainers(scope: TenantScope, hostId: string): Promise<ContainerLatest[]> {
    const { rows } = await this.#pool.query(
      `SELECT DISTINCT ON (container_id) * FROM telemetry.metrics_container
       WHERE organization_id = $1 AND project_id = $2 AND host_id = $3 AND ts > now() - interval '15 minutes'
       ORDER BY container_id, ts DESC`,
      [scope.organizationId, scope.projectId, hostId],
    );
    return rows
      .map((r) => ({
        containerId: r.container_id,
        name: r.name,
        state: r.state,
        ts: (r.ts as Date).toISOString(),
        cpuPct: num(r.cpu_pct),
        memUsed: num(r.mem_used),
        memLimit: num(r.mem_limit),
        memPct: num(r.mem_pct),
        netRxBps: num(r.net_rx_bps),
        netTxBps: num(r.net_tx_bps),
        blkReadBps: num(r.blk_read_bps),
        blkWriteBps: num(r.blk_write_bps),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async containerSeries(scope: TenantScope, hostId: string, containerId: string, from: Date, to: Date, maxPoints = 300): Promise<Series<ContainerPoint>> {
    const step = pickStep(from, to, maxPoints);
    const p = plan(from, to, step);
    const bucket = (col: string) => `to_timestamp(floor(extract(epoch FROM ${col}) / ${step}) * ${step})`;
    const args = (a: Date, b: Date) => [scope.organizationId, scope.projectId, hostId, containerId, a, b];
    const parts: Promise<pg.QueryResult>[] = [];
    if (p.rollup)
      parts.push(
        this.#pool.query(
          `SELECT ${bucket('hour')} b, sum(samples)::int n, sum(cpu_avg * samples) / nullif(sum(samples), 0) cpu, max(cpu_max) cpu_max,
                  sum(mem_used_avg * samples) / nullif(sum(samples), 0) mem, max(mem_used_max) mem_max,
                  sum(mem_pct_avg * samples) / nullif(sum(samples), 0) mem_pct,
                  sum(net_rx_avg * samples) / nullif(sum(samples), 0) rx, sum(net_tx_avg * samples) / nullif(sum(samples), 0) tx,
                  sum(blk_read_avg * samples) / nullif(sum(samples), 0) rd, sum(blk_write_avg * samples) / nullif(sum(samples), 0) wr
           FROM telemetry.metrics_container_1h
           WHERE organization_id = $1 AND project_id = $2 AND host_id = $3 AND container_id = $4 AND hour >= $5 AND hour < $6 GROUP BY 1`,
          args(p.rollup[0], p.rollup[1]),
        ),
      );
    if (p.raw)
      parts.push(
        this.#pool.query(
          `SELECT ${bucket('ts')} b, count(*)::int n, avg(cpu_pct) cpu, max(cpu_pct) cpu_max, avg(mem_used) mem, max(mem_used) mem_max,
                  avg(mem_pct) mem_pct, avg(net_rx_bps) rx, avg(net_tx_bps) tx, avg(blk_read_bps) rd, avg(blk_write_bps) wr
           FROM telemetry.metrics_container
           WHERE organization_id = $1 AND project_id = $2 AND host_id = $3 AND container_id = $4 AND ts >= $5 AND ts < $6 GROUP BY 1`,
          args(p.raw[0], p.raw[1]),
        ),
      );
    const merged = mergeBuckets((await Promise.all(parts)).flatMap((r) => r.rows), ['cpu', 'mem', 'mem_pct', 'rx', 'tx', 'rd', 'wr'], ['cpu_max', 'mem_max']);
    return {
      stepSeconds: step,
      source: p.rollup && p.raw ? 'hybrid' : p.rollup ? 'rollup' : 'raw',
      points: merged.map((r) => ({
        ts: r.ts,
        cpu: g(r, 'cpu'), cpuMax: g(r, 'cpu_max'), memUsed: g(r, 'mem'), memUsedMax: g(r, 'mem_max'), memPct: g(r, 'mem_pct'),
        netRxBps: g(r, 'rx'), netTxBps: g(r, 'tx'), blkReadBps: g(r, 'rd'), blkWriteBps: g(r, 'wr'),
      })),
    };
  }

  async hostAggregates(projectIds: string[], minutes: number) {
    if (!projectIds.length) return [];
    const { rows } = await this.#pool.query(
      `SELECT project_id, host_id, count(*)::int n, avg(cpu_pct) cpu, avg(mem_pct) mem, max(disk_used_pct) disk, avg(load1) load1,
              avg(CASE WHEN swap_total > 0 THEN swap_used::float8 / swap_total * 100 END) swap
       FROM telemetry.metrics_host WHERE project_id = ANY($1) AND ts > now() - make_interval(mins => $2) AND ts <= now() + interval '5 minutes'
       GROUP BY project_id, host_id`,
      [projectIds, minutes],
    );
    return rows.map((r) => ({ projectId: r.project_id, hostId: r.host_id, samples: r.n, cpu: num(r.cpu), memory: num(r.mem), disk: num(r.disk), load1: num(r.load1), swap: num(r.swap) }));
  }

  async rollupHour(hour: Date): Promise<void> {
    const from = new Date(Math.floor(hour.getTime() / HOUR) * HOUR);
    const to = new Date(from.getTime() + HOUR);
    await this.#pool.query(
      `INSERT INTO telemetry.metrics_host_1h (organization_id, project_id, host_id, hour, samples, cpu_avg, cpu_max, mem_pct_avg, mem_pct_max,
         load1_avg, load1_max, disk_used_pct_max, disk_read_avg, disk_write_avg, net_rx_avg, net_tx_avg)
       SELECT organization_id, project_id, host_id, $1, count(*), avg(cpu_pct), max(cpu_pct), avg(mem_pct), max(mem_pct), avg(load1), max(load1),
              max(disk_used_pct), avg(disk_read_bps), avg(disk_write_bps), avg(net_rx_bps), avg(net_tx_bps)
       FROM telemetry.metrics_host WHERE ts >= $1 AND ts < $2 GROUP BY organization_id, project_id, host_id
       ON CONFLICT (project_id, host_id, hour) DO UPDATE SET samples = excluded.samples, cpu_avg = excluded.cpu_avg, cpu_max = excluded.cpu_max,
         mem_pct_avg = excluded.mem_pct_avg, mem_pct_max = excluded.mem_pct_max, load1_avg = excluded.load1_avg, load1_max = excluded.load1_max,
         disk_used_pct_max = excluded.disk_used_pct_max, disk_read_avg = excluded.disk_read_avg, disk_write_avg = excluded.disk_write_avg,
         net_rx_avg = excluded.net_rx_avg, net_tx_avg = excluded.net_tx_avg`,
      [from, to],
    );
    await this.#pool.query(
      `INSERT INTO telemetry.metrics_container_1h (organization_id, project_id, host_id, container_id, hour, samples, cpu_avg, cpu_max,
         mem_used_avg, mem_used_max, mem_pct_avg, net_rx_avg, net_tx_avg, blk_read_avg, blk_write_avg)
       SELECT organization_id, project_id, host_id, container_id, $1, count(*), avg(cpu_pct), max(cpu_pct), avg(mem_used), max(mem_used),
              avg(mem_pct), avg(net_rx_bps), avg(net_tx_bps), avg(blk_read_bps), avg(blk_write_bps)
       FROM telemetry.metrics_container WHERE ts >= $1 AND ts < $2 GROUP BY organization_id, project_id, host_id, container_id
       ON CONFLICT (project_id, host_id, container_id, hour) DO UPDATE SET samples = excluded.samples, cpu_avg = excluded.cpu_avg,
         cpu_max = excluded.cpu_max, mem_used_avg = excluded.mem_used_avg, mem_used_max = excluded.mem_used_max, mem_pct_avg = excluded.mem_pct_avg,
         net_rx_avg = excluded.net_rx_avg, net_tx_avg = excluded.net_tx_avg, blk_read_avg = excluded.blk_read_avg, blk_write_avg = excluded.blk_write_avg`,
      [from, to],
    );
  }
}

/** Combines rows for the same bucket coming from rollups and raw samples (weighted averages, max of maxima). */
export function mergeBuckets(rows: Record<string, unknown>[], avgCols: string[], maxCols: string[]) {
  const by = new Map<string, { n: number; v: Record<string, number | null> }>();
  for (const r of rows) {
    const ts = (r.b as Date).toISOString();
    const n = Number(r.n);
    const cur = by.get(ts);
    if (!cur) {
      by.set(ts, { n, v: Object.fromEntries([...avgCols, ...maxCols].map((c) => [c, num(r[c])])) });
      continue;
    }
    for (const c of avgCols) {
      const a = cur.v[c] ?? null;
      const b = num(r[c]);
      cur.v[c] = a === null ? b : b === null ? a : (a * cur.n + b * n) / (cur.n + n);
    }
    for (const c of maxCols) {
      const a = cur.v[c] ?? null;
      const b = num(r[c]);
      cur.v[c] = a === null ? b : b === null ? a : Math.max(a, b);
    }
    cur.n += n;
  }
  const round = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ts, { v }]) => ({ ts, ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, round(x)])) }) as { ts: string } & Record<string, number | null>);
}
