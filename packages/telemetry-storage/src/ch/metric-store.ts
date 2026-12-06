import type { ContainerMetricData, HostMetricData, NormalizedEvent, ProcessMetricData } from '@moooni/telemetry-schema';
import type { TenantScope } from '../types.ts';
import type { ContainerLatest, ContainerPoint, HostLatest, HostPoint, MetricStore, ProcessInstance, ProcessPoint, ProcessQuery, Series } from '../metric-types.ts';
import { appMetricRows, int, mergeBuckets, num, pickStep, plan, sum } from '../pg/metric-store.ts';
import type { AppMetricInfo, AppMetricRow, AppMetricSeriesInfo, AppMetricType } from '../app-metrics.ts';
import { type ClickHouseClient, Params, chTime, iso, nz, rows } from './client.ts';
import { dedupToken, freshEvents } from './dedup.ts';

const HOUR = 3_600_000;
const g = (r: Record<string, unknown>, k: string) => (r[k] as number | null | undefined) ?? null;
const kind = (e: NormalizedEvent) => (e.data as { kind?: string }).kind;
/** Bucket rows for mergeBuckets: `b` is epoch seconds from ClickHouse. */
const asBuckets = (r: Record<string, unknown>[]) => r.map((x) => ({ ...x, b: new Date(Number(x.b) * 1000) }));

/** A row of appMetricRows (PostgreSQL column order) as a ClickHouse app_metrics row. */
const toChAppRow = (r: unknown[]) => {
  const [organization_id, project_id, event_id, ts, start_ts, name, type, temporality, monotonic, unit, service, environment, host_id, series, attributes, value, count, sumV, min, max, bounds, buckets] = r;
  return {
    organization_id, project_id, event_id, ts, start_ts, name, type, temporality, monotonic, unit, service, environment, host_id, series,
    attributes: JSON.parse(attributes as string), value, count, sum: sumV, min, max,
    bounds: bounds ? JSON.parse(bounds as string) : [], buckets: buckets ? JSON.parse(buckets as string) : [],
  };
};
const nnum = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** ClickHouse metric store (ADR 0019): same series planning (raw / hourly rollups) and merging as PgMetricStore. */
export class ChMetricStore implements MetricStore {
  readonly #ch: ClickHouseClient;
  constructor(ch: ClickHouseClient) {
    this.#ch = ch;
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    const [hosts, ctrs, procs, apps] = await Promise.all([
      freshEvents(this.#ch, 'metrics_host', events.filter((e) => kind(e) === 'host')),
      freshEvents(this.#ch, 'metrics_container', events.filter((e) => kind(e) === 'containers')),
      freshEvents(this.#ch, 'metrics_process', events.filter((e) => kind(e) === 'process')),
      freshEvents(this.#ch, 'app_metrics', events.filter((e) => kind(e) === 'otel')),
    ]);
    const stored = new Set<string>();
    const write = async (table: string, src: NormalizedEvent[], values: Record<string, unknown>[]) => {
      if (!values.length) return;
      await this.#ch.insert({ table, values, format: 'JSONEachRow', clickhouse_settings: { insert_deduplication_token: dedupToken(src) } });
      for (const e of src) stored.add(e.eventId);
    };
    const hostRows = hosts.map((e) => {
      const d = e.data as unknown as HostMetricData;
      return {
        organization_id: e.organizationId, project_id: e.projectId, host_id: e.hostId, event_id: e.eventId, ts: chTime(e.ts),
        cpu_pct: d.cpu?.usage_pct ?? null, cpu_user: d.cpu?.user_pct ?? null, cpu_system: d.cpu?.system_pct ?? null,
        cpu_iowait: d.cpu?.iowait_pct ?? null, cpu_steal: d.cpu?.steal_pct ?? null, cores: int(d.cpu?.cores),
        load1: d.load?.l1 ?? null, load5: d.load?.l5 ?? null, load15: d.load?.l15 ?? null,
        mem_total: int(d.mem?.total), mem_used: int(d.mem?.used), mem_pct: d.mem?.used_pct ?? null,
        swap_total: int(d.mem?.swap_total), swap_used: int(d.mem?.swap_used),
        disk_used_pct: d.disks.length ? Math.max(...d.disks.map((x) => x.used_pct)) : null,
        disk_read_bps: d.disk_io.length ? sum(d.disk_io.map((x) => x.read_bps)) : null,
        disk_write_bps: d.disk_io.length ? sum(d.disk_io.map((x) => x.write_bps)) : null,
        net_rx_bps: d.net.length ? sum(d.net.map((x) => x.rx_bps)) : null,
        net_tx_bps: d.net.length ? sum(d.net.map((x) => x.tx_bps)) : null,
        processes: Math.round(d.processes), uptime_sec: Math.round(d.uptime_sec),
        details: JSON.stringify({ disks: d.disks, disk_io: d.disk_io, net: d.net, temps: d.temps ?? [] }),
      };
    });
    const ctrRows = ctrs.flatMap((e) =>
      (e.data as unknown as ContainerMetricData).containers.map((c) => ({
        organization_id: e.organizationId, project_id: e.projectId, host_id: e.hostId, container_id: c.id, event_id: e.eventId,
        ts: chTime(e.ts), name: c.name, state: c.state, cpu_pct: c.cpu_pct, mem_used: Math.round(c.mem_used), mem_limit: Math.round(c.mem_limit),
        mem_pct: c.mem_pct, net_rx_bps: c.net_rx_bps, net_tx_bps: c.net_tx_bps, blk_read_bps: c.blk_read_bps, blk_write_bps: c.blk_write_bps,
      })),
    );
    const procRows = procs.map((e) => {
      const d = e.data as unknown as ProcessMetricData;
      return {
        organization_id: e.organizationId, project_id: e.projectId, application_id: e.applicationId, environment: e.environment ?? '',
        service: e.service ?? '', host_id: e.hostId, pid: d.pid, event_id: e.eventId, ts: chTime(e.ts), runtime: d.runtime,
        runtime_version: d.runtime_version, release: e.release ?? '', uptime_sec: Math.round(d.uptime_sec), cpu_pct: d.cpu_pct,
        rss: Math.round(d.rss), heap_used: Math.round(d.heap_used), heap_total: Math.round(d.heap_total),
        external: d.external === undefined ? null : Math.round(d.external), el_p50: d.event_loop?.p50_ms ?? null,
        el_p99: d.event_loop?.p99_ms ?? null, el_max: d.event_loop?.max_ms ?? null, el_util: d.event_loop?.utilization ?? null,
        gc_count: d.gc ? Math.round(d.gc.count) : null, gc_pause_ms: d.gc?.pause_ms ?? null,
        handles: d.active_handles === undefined ? null : Math.round(d.active_handles),
      };
    });
    await Promise.all([
      write('metrics_host', hosts, hostRows),
      write('metrics_container', ctrs.filter((e) => (e.data as unknown as ContainerMetricData).containers.length), ctrRows),
      write('metrics_process', procs, procRows),
      write('app_metrics', apps, apps.flatMap((e) => appMetricRows(e).map(toChAppRow))),
    ]);
    return stored.size;
  }

  async latestHosts(scope: TenantScope, hostIds?: string[]): Promise<Map<string, HostLatest>> {
    const p = new Params();
    const now = Date.now();
    const r = await rows(this.#ch, `SELECT *, toUnixTimestamp64Milli(ts) ts_ms FROM metrics_host
      WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
        AND ts > ${p.time(now - 15 * 60_000)} AND ts <= ${p.time(now + 5 * 60_000)}
        ${hostIds ? `AND host_id IN ${p.add(hostIds, 'Array(String)')}` : ''}
      ORDER BY host_id, ts DESC LIMIT 1 BY host_id`, p);
    return new Map(
      r.map((x) => [
        x.host_id as string,
        {
          hostId: x.host_id as string, ts: iso(x.ts_ms as number), cpuPct: num(x.cpu_pct), memPct: num(x.mem_pct), memUsed: num(x.mem_used),
          memTotal: num(x.mem_total), load1: num(x.load1), load5: num(x.load5), load15: num(x.load15), diskUsedPct: num(x.disk_used_pct),
          netRxBps: num(x.net_rx_bps), netTxBps: num(x.net_tx_bps), cores: num(x.cores), processes: num(x.processes), uptimeSec: num(x.uptime_sec),
          details: JSON.parse((x.details as string) || '{}') as Record<string, unknown>,
        },
      ]),
    );
  }

  /** Weighted average of hourly averages: sum(avg * samples) / sum(samples). */
  static #w(col: string) {
    return `sumIf(${col} * samples, ${col} IS NOT NULL) / nullIf(sumIf(samples, ${col} IS NOT NULL), 0)`;
  }

  async hostSeries(scope: TenantScope, hostId: string, from: Date, to: Date, maxPoints = 300): Promise<Series<HostPoint>> {
    const step = pickStep(from, to, maxPoints);
    const pl = plan(from, to, step);
    const w = ChMetricStore.#w;
    const scoped = (p: Params) => `organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')} AND host_id = ${p.add(hostId, 'String')}`;
    const parts: Promise<Record<string, unknown>[]>[] = [];
    if (pl.rollup) {
      const p = new Params();
      parts.push(rows(this.#ch, `SELECT intDiv(toUnixTimestamp(hour), ${step}) * ${step} b, sum(samples) n, ${w('cpu_avg')} cpu, max(cpu_max) cpu_max,
          ${w('mem_pct_avg')} mem, max(mem_pct_max) mem_max, ${w('load1_avg')} load1, max(disk_used_pct_max) disk,
          ${w('disk_read_avg')} rd, ${w('disk_write_avg')} wr, ${w('net_rx_avg')} rx, ${w('net_tx_avg')} tx
        FROM metrics_host_1h FINAL WHERE ${scoped(p)} AND hour >= toDateTime(${p.time(pl.rollup[0])}) AND hour < toDateTime(${p.time(pl.rollup[1])})
        GROUP BY b`, p));
    }
    if (pl.raw) {
      const p = new Params();
      parts.push(rows(this.#ch, `SELECT intDiv(toUnixTimestamp(ts), ${step}) * ${step} b, count() n, avg(cpu_pct) cpu, max(cpu_pct) cpu_max,
          avg(mem_pct) mem, max(mem_pct) mem_max, avg(load1) load1, max(disk_used_pct) disk, avg(disk_read_bps) rd, avg(disk_write_bps) wr,
          avg(net_rx_bps) rx, avg(net_tx_bps) tx
        FROM metrics_host WHERE ${scoped(p)} AND ts >= ${p.time(pl.raw[0])} AND ts < ${p.time(pl.raw[1])} GROUP BY b`, p));
    }
    const merged = mergeBuckets(asBuckets((await Promise.all(parts)).flat()), ['cpu', 'mem', 'load1', 'rd', 'wr', 'rx', 'tx'], ['cpu_max', 'mem_max', 'disk']);
    return {
      stepSeconds: step,
      source: pl.rollup && pl.raw ? 'hybrid' : pl.rollup ? 'rollup' : 'raw',
      points: merged.map((r) => ({
        ts: r.ts, cpu: g(r, 'cpu'), cpuMax: g(r, 'cpu_max'), memPct: g(r, 'mem'), memPctMax: g(r, 'mem_max'), load1: g(r, 'load1'),
        diskUsedPct: g(r, 'disk'), diskReadBps: g(r, 'rd'), diskWriteBps: g(r, 'wr'), netRxBps: g(r, 'rx'), netTxBps: g(r, 'tx'),
      })),
    };
  }

  async latestContainers(scope: TenantScope, hostId: string): Promise<ContainerLatest[]> {
    const p = new Params();
    const r = await rows(this.#ch, `SELECT *, toUnixTimestamp64Milli(ts) ts_ms FROM metrics_container
      WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
        AND host_id = ${p.add(hostId, 'String')} AND ts > ${p.time(Date.now() - 15 * 60_000)}
      ORDER BY container_id, ts DESC LIMIT 1 BY container_id`, p);
    return r
      .map((x) => ({
        containerId: x.container_id as string, name: x.name as string, state: x.state as string, ts: iso(x.ts_ms as number),
        cpuPct: num(x.cpu_pct), memUsed: num(x.mem_used), memLimit: num(x.mem_limit), memPct: num(x.mem_pct), netRxBps: num(x.net_rx_bps),
        netTxBps: num(x.net_tx_bps), blkReadBps: num(x.blk_read_bps), blkWriteBps: num(x.blk_write_bps),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async containerSeries(scope: TenantScope, hostId: string, containerId: string, from: Date, to: Date, maxPoints = 300): Promise<Series<ContainerPoint>> {
    const step = pickStep(from, to, maxPoints);
    const pl = plan(from, to, step);
    const w = ChMetricStore.#w;
    const scoped = (p: Params) =>
      `organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')} AND host_id = ${p.add(hostId, 'String')} AND container_id = ${p.add(containerId, 'String')}`;
    const parts: Promise<Record<string, unknown>[]>[] = [];
    if (pl.rollup) {
      const p = new Params();
      parts.push(rows(this.#ch, `SELECT intDiv(toUnixTimestamp(hour), ${step}) * ${step} b, sum(samples) n, ${w('cpu_avg')} cpu, max(cpu_max) cpu_max,
          ${w('mem_used_avg')} mem, max(mem_used_max) mem_max, ${w('mem_pct_avg')} mem_pct, ${w('net_rx_avg')} rx, ${w('net_tx_avg')} tx,
          ${w('blk_read_avg')} rd, ${w('blk_write_avg')} wr
        FROM metrics_container_1h FINAL WHERE ${scoped(p)} AND hour >= toDateTime(${p.time(pl.rollup[0])}) AND hour < toDateTime(${p.time(pl.rollup[1])})
        GROUP BY b`, p));
    }
    if (pl.raw) {
      const p = new Params();
      parts.push(rows(this.#ch, `SELECT intDiv(toUnixTimestamp(ts), ${step}) * ${step} b, count() n, avg(cpu_pct) cpu, max(cpu_pct) cpu_max,
          avg(mem_used) mem, max(mem_used) mem_max, avg(mem_pct) mem_pct, avg(net_rx_bps) rx, avg(net_tx_bps) tx, avg(blk_read_bps) rd,
          avg(blk_write_bps) wr
        FROM metrics_container WHERE ${scoped(p)} AND ts >= ${p.time(pl.raw[0])} AND ts < ${p.time(pl.raw[1])} GROUP BY b`, p));
    }
    const merged = mergeBuckets(asBuckets((await Promise.all(parts)).flat()), ['cpu', 'mem', 'mem_pct', 'rx', 'tx', 'rd', 'wr'], ['cpu_max', 'mem_max']);
    return {
      stepSeconds: step,
      source: pl.rollup && pl.raw ? 'hybrid' : pl.rollup ? 'rollup' : 'raw',
      points: merged.map((r) => ({
        ts: r.ts, cpu: g(r, 'cpu'), cpuMax: g(r, 'cpu_max'), memUsed: g(r, 'mem'), memUsedMax: g(r, 'mem_max'), memPct: g(r, 'mem_pct'),
        netRxBps: g(r, 'rx'), netTxBps: g(r, 'tx'), blkReadBps: g(r, 'rd'), blkWriteBps: g(r, 'wr'),
      })),
    };
  }

  async hostAggregates(projectIds: string[], minutes: number) {
    if (!projectIds.length) return [];
    const p = new Params();
    const now = Date.now();
    const r = await rows(this.#ch, `SELECT toString(project_id) pid, host_id, count() n, avg(cpu_pct) cpu, avg(mem_pct) mem, max(disk_used_pct) disk,
        avg(load1) load1, avg(if(swap_total > 0, swap_used / swap_total * 100, NULL)) swap
      FROM metrics_host WHERE project_id IN ${p.add(projectIds, 'Array(UUID)')} AND ts > ${p.time(now - minutes * 60_000)} AND ts <= ${p.time(now + 5 * 60_000)}
      GROUP BY project_id, host_id`, p);
    return r.map((x) => ({ projectId: x.pid as string, hostId: x.host_id as string, samples: Number(x.n), cpu: num(x.cpu), memory: num(x.mem), disk: num(x.disk), load1: num(x.load1), swap: num(x.swap) }));
  }

  async rollupHour(hour: Date): Promise<void> {
    const start = Math.floor(hour.getTime() / HOUR) * HOUR;
    const p = new Params();
    const h = `toDateTime(${p.time(start)})`;
    const range = `ts >= ${p.time(start)} AND ts < ${p.time(start + HOUR)}`;
    const v = p.add(Date.now(), 'UInt64');
    await this.#ch.command({
      query: `INSERT INTO metrics_host_1h (organization_id, project_id, host_id, hour, samples, cpu_avg, cpu_max, mem_pct_avg, mem_pct_max,
          load1_avg, load1_max, disk_used_pct_max, disk_read_avg, disk_write_avg, net_rx_avg, net_tx_avg, version)
        SELECT organization_id, project_id, host_id, ${h}, count(), avg(cpu_pct), max(cpu_pct), avg(mem_pct), max(mem_pct), avg(load1), max(load1),
          max(disk_used_pct), avg(disk_read_bps), avg(disk_write_bps), avg(net_rx_bps), avg(net_tx_bps), ${v}
        FROM metrics_host WHERE ${range} GROUP BY organization_id, project_id, host_id`,
      query_params: p.values,
    });
    await this.#ch.command({
      query: `INSERT INTO metrics_container_1h (organization_id, project_id, host_id, container_id, hour, samples, cpu_avg, cpu_max, mem_used_avg,
          mem_used_max, mem_pct_avg, net_rx_avg, net_tx_avg, blk_read_avg, blk_write_avg, version)
        SELECT organization_id, project_id, host_id, container_id, ${h}, count(), avg(cpu_pct), max(cpu_pct), avg(mem_used), max(mem_used),
          avg(mem_pct), avg(net_rx_bps), avg(net_tx_bps), avg(blk_read_bps), avg(blk_write_bps), ${v}
        FROM metrics_container WHERE ${range} GROUP BY organization_id, project_id, host_id, container_id`,
      query_params: p.values,
    });
  }

  // ---------- application processes (ADR 0017) ----------
  #processWhere(q: ProcessQuery, p: Params): string {
    let w = `organization_id = ${p.add(q.organizationId, 'UUID')} AND project_id = ${p.add(q.projectId, 'UUID')} AND ts >= ${p.time(q.from)} AND ts < ${p.time(q.to)}`;
    if (q.service !== undefined) w += ` AND service = ${p.add(q.service, 'String')}`;
    if (q.environment) w += ` AND environment = ${p.add(q.environment, 'String')}`;
    return w;
  }

  async processInstances(q: ProcessQuery, limit = 200): Promise<ProcessInstance[]> {
    const p = new Params();
    const last = (c: string) => `argMax(${c}, ts) l_${c}`;
    const r = await rows(this.#ch, `SELECT service, environment, host_id, pid, toUnixTimestamp64Milli(min(ts)) first_ms, toUnixTimestamp64Milli(max(ts)) last_ms,
        ${['runtime', 'runtime_version', 'release', 'uptime_sec', 'cpu_pct', 'rss', 'heap_used', 'heap_total', 'el_p99', 'el_util'].map(last).join(', ')}
      FROM metrics_process WHERE ${this.#processWhere(q, p)} GROUP BY service, environment, host_id, pid
      ORDER BY last_ms DESC LIMIT ${Math.max(1, limit)}`, p);
    return r.map((x) => ({
      service: x.service as string, environment: x.environment as string, hostId: x.host_id as string, pid: Number(x.pid),
      runtime: x.l_runtime as string, runtimeVersion: x.l_runtime_version as string, release: nz(x.l_release),
      firstSeen: iso(x.first_ms as number), lastSeen: iso(x.last_ms as number), uptimeSec: num(x.l_uptime_sec), cpuPct: num(x.l_cpu_pct),
      rss: num(x.l_rss), heapUsed: num(x.l_heap_used), heapTotal: num(x.l_heap_total), eventLoopP99Ms: num(x.l_el_p99), eventLoopUtilization: num(x.l_el_util),
    }));
  }

  async processServices(q: ProcessQuery): Promise<{ service: string; instances: number; lastSeen: string }[]> {
    const p = new Params();
    const r = await rows(this.#ch, `SELECT service, uniqExact(host_id, pid) n, toUnixTimestamp64Milli(max(ts)) last_ms FROM metrics_process
      WHERE ${this.#processWhere({ ...q, service: undefined }, p)} GROUP BY service ORDER BY service`, p);
    return r.map((x) => ({ service: x.service as string, instances: Number(x.n), lastSeen: iso(x.last_ms as number) }));
  }

  async processSeries(q: ProcessQuery, maxPoints = 300): Promise<{ stepSeconds: number; points: ProcessPoint[] }> {
    const step = Math.max(60, pickStep(q.from, q.to, maxPoints));
    const p = new Params();
    const r = await rows(this.#ch, `SELECT intDiv(toUnixTimestamp(ts), ${step}) * ${step} b, uniqExact(host_id, pid) n, avg(cpu_pct) cpu,
        max(cpu_pct) cpu_max, avg(rss) rss_avg, max(rss) rss_max, avg(heap_used) heap, avg(heap_total) heap_total_avg, avg(el_p99) el_p99_avg,
        max(el_max) el_max_max, avg(el_util) el_util_avg, sum(gc_pause_ms) gc
      FROM metrics_process WHERE ${this.#processWhere(q, p)} GROUP BY b ORDER BY b`, p);
    const by = new Map(r.map((x) => [Number(x.b) * 1000, x]));
    const points: ProcessPoint[] = [];
    const ms = step * 1000;
    for (let t = Math.floor(q.from.getTime() / ms) * ms; t < q.to.getTime(); t += ms) {
      const x = by.get(t);
      const n = x ? Number(x.n) : 0;
      points.push({
        ts: iso(t), instances: n, cpu: x ? num(x.cpu) : null, cpuMax: x ? num(x.cpu_max) : null, rss: x ? num(x.rss_avg) : null,
        rssMax: x ? num(x.rss_max) : null, heapUsed: x ? num(x.heap) : null, heapTotal: x ? num(x.heap_total_avg) : null,
        eventLoopP99: x ? num(x.el_p99_avg) : null, eventLoopMax: x ? num(x.el_max_max) : null, eventLoopUtilization: x ? num(x.el_util_avg) : null,
        gcPauseMsPerMin: x && x.gc !== null && n ? Number(x.gc) / n / (step / 60) : null,
      });
    }
    return { stepSeconds: step, points };
  }

  // ---------- application metrics from OpenTelemetry (ADR 0046) ----------
  async appMetrics(scope: TenantScope, from: Date, to: Date): Promise<AppMetricInfo[]> {
    const p = new Params();
    const r = await rows(this.#ch, `SELECT name, argMax(type, ts) type, argMax(unit, ts) unit, argMax(temporality, ts) temporality, argMax(monotonic, ts) monotonic, uniqExact(series) series,
        groupUniqArray(service) services, toUnixTimestamp64Milli(max(ts)) last_ms
      FROM app_metrics WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
        AND ts >= ${p.time(from)} AND ts < ${p.time(to)}
      GROUP BY name ORDER BY name LIMIT 1000`, p);
    return r.map((x) => ({
      name: String(x.name),
      type: x.type as AppMetricType,
      temporality: x.temporality as AppMetricInfo['temporality'],
      monotonic: Boolean(x.monotonic),
      unit: String(x.unit),
      series: Number(x.series),
      services: (x.services as string[]).filter(Boolean).sort(),
      lastSeen: iso(x.last_ms as string),
    }));
  }

  async appMetricSeries(scope: TenantScope, name: string, from: Date, to: Date, limit: number): Promise<AppMetricSeriesInfo[]> {
    const p = new Params();
    const r = await rows(this.#ch, `SELECT series, any(service) service, any(environment) environment, any(host_id) host_id, any(attributes) attributes
      FROM app_metrics WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
        AND name = ${p.add(name, 'String')} AND ts >= ${p.time(from)} AND ts < ${p.time(to)}
      GROUP BY series ORDER BY series LIMIT ${p.add(limit, 'UInt32')}`, p);
    return r.map((x) => ({ series: String(x.series), service: String(x.service), environment: String(x.environment), hostId: String(x.host_id), attributes: x.attributes as Record<string, string> }));
  }

  async appMetricPoints(scope: TenantScope, name: string, series: string[], from: Date, to: Date, limit: number): Promise<AppMetricRow[]> {
    if (!series.length) return [];
    const p = new Params();
    // FINAL: a retried insert not merged yet must not count twice.
    const r = await rows(this.#ch, `SELECT series, toUnixTimestamp64Milli(ts) ts_ms, if(isNull(start_ts), NULL, toUnixTimestamp64Milli(assumeNotNull(start_ts))) start_ms,
        type, temporality, monotonic, value, count, sum, min, max, bounds, buckets
      FROM app_metrics FINAL WHERE organization_id = ${p.add(scope.organizationId, 'UUID')} AND project_id = ${p.add(scope.projectId, 'UUID')}
        AND name = ${p.add(name, 'String')} AND series IN ${p.add(series, 'Array(String)')} AND ts >= ${p.time(from)} AND ts < ${p.time(to)}
      ORDER BY series, ts LIMIT ${p.add(limit, 'UInt32')}`, p);
    return r.map((x) => ({
      series: String(x.series),
      ts: Number(x.ts_ms),
      start: nnum(x.start_ms),
      type: x.type as AppMetricType,
      temporality: x.temporality as AppMetricRow['temporality'],
      monotonic: Boolean(x.monotonic),
      value: nnum(x.value),
      count: nnum(x.count),
      sum: nnum(x.sum),
      min: nnum(x.min),
      max: nnum(x.max),
      bounds: (x.bounds as number[]).length ? (x.bounds as number[]).map(Number) : null,
      buckets: (x.buckets as number[]).length ? (x.buckets as number[]).map(Number) : null,
    }));
  }
}
