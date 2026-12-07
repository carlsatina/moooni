import type { NormalizedEvent, TransactionData } from '@moooni/telemetry-schema';
import type { TenantScope } from '../types.ts';
import { NO_APPLICATION, fromRollupApp, type PerfPoint, type PerfQuery, type PerfStats, type TraceSpan, type TraceStore, type TraceTransaction, type TransactionRow, type TransactionSample, type VitalsRow } from '../trace-types.ts';
import { STEPS, fillBuckets, histogramPercentiles, isError, r1, rate } from '../pg/trace-store.ts';
import { type ClickHouseClient, Params, chTime, iso, nz, rows } from './client.ts';
import { dedupToken, freshEvents } from './dedup.ts';

const HOUR = 3_600_000;
/** Same log-scale latency buckets as PostgreSQL: bucket b holds [1.1^b − 1, 1.1^(b+1) − 1) ms. */
const BUCKET_SQL = `least(250, toInt16(floor(log(duration_ms + 1) / log(1.1))))`;
/** quantileExactInclusive interpolates linearly like PostgreSQL's percentile_cont, so raw percentiles match exactly. */
const Q4 = `quantilesExactInclusive(0.5, 0.75, 0.95, 0.99)(duration_ms)`;
const fin = (v: unknown) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

interface Opts {
  rawWindowMs?: number;
  rawRetentionDays?: number;
}

/**
 * ClickHouse transactions and spans (ADR 0016 / 0019). The transaction-name registry (cardinality cap, needs unique
 * inserts) stays in PostgreSQL: `names` is the store that answers resolveNames.
 */
export class ChTraceStore implements TraceStore {
  readonly #ch: ClickHouseClient;
  readonly #names: Pick<TraceStore, 'resolveNames'>;
  readonly #o: Required<Opts>;
  constructor(ch: ClickHouseClient, names: Pick<TraceStore, 'resolveNames'>, opts: Opts = {}) {
    this.#ch = ch;
    this.#names = names;
    this.#o = { rawWindowMs: 48 * HOUR, rawRetentionDays: 7, ...opts };
  }

  #raw(q: PerfQuery): boolean {
    return q.to.getTime() - q.from.getTime() <= this.#o.rawWindowMs && q.from.getTime() >= Date.now() - this.#o.rawRetentionDays * 24 * HOUR;
  }

  #where(q: PerfQuery, p: Params, col: 'ts' | 'hour' = 'ts'): string {
    const from = col === 'hour' ? Math.floor(q.from.getTime() / HOUR) * HOUR : q.from.getTime();
    const t = (v: number) => (col === 'hour' ? `toDateTime(${p.time(v)})` : p.time(v));
    const parts = [`organization_id = ${p.add(q.organizationId, 'UUID')}`, `project_id = ${p.add(q.projectId, 'UUID')}`, `${col} >= ${t(from)}`, `${col} < ${t(q.to.getTime())}`];
    if (q.environment !== undefined) parts.push(`environment = ${p.add(q.environment, 'String')}`);
    if (q.ops?.length) parts.push(`op IN ${p.add(q.ops, 'Array(String)')}`);
    if (q.excludeOps?.length) parts.push(`op NOT IN ${p.add(q.excludeOps, 'Array(String)')}`);
    if (q.name !== undefined) parts.push(`name = ${p.add(q.name, 'String')}`);
    // Raw rows keep NULL for "no application"; the rollup key stores the nil UUID instead.
    if (q.applicationId !== undefined)
      parts.push(col === 'hour' ? `application_id = ${p.add(q.applicationId ?? NO_APPLICATION, 'UUID')}` : q.applicationId === null ? 'application_id IS NULL' : `application_id = ${p.add(q.applicationId, 'UUID')}`);
    return parts.join(' AND ');
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    if (!events.length) return 0;
    const fresh = await freshEvents(this.#ch, 'transactions', events);
    if (!fresh.length) return 0;
    const tx = fresh.map((e) => {
      const d = e.data as unknown as TransactionData;
      const m = d.measurements ?? {};
      return {
        organization_id: e.organizationId, project_id: e.projectId, application_id: e.applicationId, event_id: e.eventId, trace_id: e.traceId,
        span_id: e.spanId, parent_span_id: d.parent_span_id ?? '', ts: chTime(e.ts), duration_ms: d.duration_ms, name: d.name, op: d.op,
        status: d.status ?? 'ok', is_error: isError(d), http_method: d.http?.method ?? '', http_status: d.http?.status_code ?? null,
        environment: e.environment ?? '', release: e.release ?? '', service: e.service ?? '', session_id: e.sessionId ?? '',
        sample_weight: 1 / (d.sample_rate ?? 1), span_count: d.spans?.length ?? 0, lcp: m.lcp ?? null, fcp: m.fcp ?? null,
        ttfb: m.ttfb ?? null, inp: m.inp ?? null, cls: m.cls ?? null,
      };
    });
    // Spans first: if the transaction insert then fails, the retry re-sends them and ReplacingMergeTree (keyed by span)
    // folds the copies; a stored transaction therefore always has its spans.
    const sp = fresh.flatMap((e) =>
      ((e.data as unknown as TransactionData).spans ?? []).map((s) => ({
        organization_id: e.organizationId, project_id: e.projectId, trace_id: e.traceId, transaction_span_id: e.spanId, span_id: s.span_id,
        parent_span_id: s.parent_span_id, ts: chTime(e.ts + s.start_offset_ms), duration_ms: s.duration_ms, op: s.op,
        description: s.description ?? '', status: s.status ?? '', data: s.data ? JSON.stringify(s.data) : '',
      })),
    );
    if (sp.length) await this.#ch.insert({ table: 'spans', values: sp, format: 'JSONEachRow', clickhouse_settings: { insert_deduplication_token: `s-${dedupToken(fresh)}` } });
    await this.#ch.insert({ table: 'transactions', values: tx, format: 'JSONEachRow', clickhouse_settings: { insert_deduplication_token: dedupToken(fresh) } });
    return fresh.length;
  }

  resolveNames(scope: TenantScope, names: string[], cap: number): Promise<Map<string, string>> {
    return this.#names.resolveNames(scope, names, cap);
  }

  async stats(q: PerfQuery): Promise<PerfStats & { exact: boolean }> {
    const minutes = Math.max(1, (q.to.getTime() - q.from.getTime()) / 60_000);
    const p = new Params();
    if (this.#raw(q)) {
      const [r] = await rows(this.#ch, `SELECT sum(sample_weight) n, sumIf(sample_weight, is_error) e, avg(duration_ms) a, ${Q4} q
        FROM transactions WHERE ${this.#where(q, p)}`, p);
      const n = Number(r?.n ?? 0);
      const qs = n ? ((r!.q as number[]) ?? []) : [];
      return { exact: true, count: Math.round(n), throughput: rate(n / minutes), errorRate: n ? Number(r!.e) / n : 0, avg: n ? r1(fin(r!.a)) : null, p50: r1(fin(qs[0])), p75: r1(fin(qs[1])), p95: r1(fin(qs[2])), p99: r1(fin(qs[3])) };
    }
    const r = await rows(this.#ch, `SELECT bucket, sum(count) n, sum(errors) e, sum(duration_sum) d FROM transactions_1h FINAL WHERE ${this.#where(q, p, 'hour')} GROUP BY bucket`, p);
    const hist = new Map<number, number>();
    let n = 0;
    let e = 0;
    let d = 0;
    for (const x of r) {
      hist.set(Number(x.bucket), Number(x.n));
      n += Number(x.n);
      e += Number(x.e);
      d += Number(x.d);
    }
    const [p50, p75, p95, p99] = histogramPercentiles(hist);
    return { exact: false, count: Math.round(n), throughput: rate(n / minutes), errorRate: n ? e / n : 0, avg: n ? r1(d / n) : null, p50: p50!, p75: p75!, p95: p95!, p99: p99! };
  }

  async series(q: PerfQuery, maxPoints = 120): Promise<{ stepSeconds: number; points: PerfPoint[] }> {
    const span = (q.to.getTime() - q.from.getTime()) / 1000;
    const raw = this.#raw(q);
    const step = Math.max(raw ? 60 : 3600, STEPS.find((s) => span / s <= maxPoints) ?? 86_400);
    const p = new Params();
    if (raw) {
      const r = await rows(this.#ch, `SELECT intDiv(toUnixTimestamp(ts), ${step}) * ${step} b, sum(sample_weight) n, sumIf(sample_weight, is_error) e,
          quantilesExactInclusive(0.5, 0.95)(duration_ms) q
        FROM transactions WHERE ${this.#where(q, p)} GROUP BY b ORDER BY b`, p);
      return {
        stepSeconds: step,
        points: fillBuckets(q, step, r.map((x) => ({ ts: iso(Number(x.b) * 1000), count: Math.round(Number(x.n)), errors: Math.round(Number(x.e)), p50: r1(fin((x.q as number[])[0])), p95: r1(fin((x.q as number[])[1])) }))),
      };
    }
    const r = await rows(this.#ch, `SELECT intDiv(toUnixTimestamp(hour), ${step}) * ${step} b, bucket, sum(count) n, sum(errors) e
      FROM transactions_1h FINAL WHERE ${this.#where(q, p, 'hour')} GROUP BY b, bucket ORDER BY b`, p);
    const by = new Map<string, { hist: Map<number, number>; n: number; e: number }>();
    for (const x of r) {
      const k = iso(Number(x.b) * 1000);
      let v = by.get(k);
      if (!v) by.set(k, (v = { hist: new Map(), n: 0, e: 0 }));
      v.hist.set(Number(x.bucket), Number(x.n));
      v.n += Number(x.n);
      v.e += Number(x.e);
    }
    return {
      stepSeconds: step,
      points: fillBuckets(q, step, [...by.entries()].map(([ts, v]) => {
        const [p50, p95] = histogramPercentiles(v.hist, [0.5, 0.95]);
        return { ts, count: Math.round(v.n), errors: Math.round(v.e), p50: p50!, p95: p95! };
      })),
    };
  }

  async transactions(q: PerfQuery, sort: 'impact' | 'count' | 'p95' | 'errorRate', limit: number): Promise<TransactionRow[]> {
    const minutes = Math.max(1, (q.to.getTime() - q.from.getTime()) / 60_000);
    let out: Omit<TransactionRow, 'impact'>[];
    const p = new Params();
    if (this.#raw(q)) {
      const r = await rows(this.#ch, `SELECT name, op, toString(application_id) aid, sum(sample_weight) n, sumIf(sample_weight, is_error) e, avg(duration_ms) a, ${Q4} q
        FROM transactions WHERE ${this.#where(q, p)} GROUP BY name, op, application_id`, p);
      out = r.map((x) => {
        const n = Number(x.n);
        const qs = x.q as number[];
        return { name: x.name as string, op: x.op as string, applicationId: nz(x.aid), count: Math.round(n), throughput: rate(n / minutes), errorRate: n ? Number(x.e) / n : 0, avg: r1(fin(x.a)), p50: r1(fin(qs[0])), p75: r1(fin(qs[1])), p95: r1(fin(qs[2])), p99: r1(fin(qs[3])) };
      });
    } else {
      const r = await rows(this.#ch, `SELECT name, op, toString(application_id) aid, bucket, sum(count) n, sum(errors) e, sum(duration_sum) d FROM transactions_1h FINAL
        WHERE ${this.#where(q, p, 'hour')} GROUP BY name, op, application_id, bucket`, p);
      const by = new Map<string, { name: string; op: string; applicationId: string | null; hist: Map<number, number>; n: number; e: number; d: number }>();
      for (const x of r) {
        const k = `${x.op as string}\u0000${x.name as string}\u0000${x.aid as string}`;
        let v = by.get(k);
        if (!v) by.set(k, (v = { name: x.name as string, op: x.op as string, applicationId: fromRollupApp(x.aid), hist: new Map(), n: 0, e: 0, d: 0 }));
        v.hist.set(Number(x.bucket), Number(x.n));
        v.n += Number(x.n);
        v.e += Number(x.e);
        v.d += Number(x.d);
      }
      out = [...by.values()].map((v) => {
        const [p50, p75, p95, p99] = histogramPercentiles(v.hist);
        return { name: v.name, op: v.op, applicationId: v.applicationId, count: Math.round(v.n), throughput: rate(v.n / minutes), errorRate: v.n ? v.e / v.n : 0, avg: v.n ? r1(v.d / v.n) : null, p50: p50!, p75: p75!, p95: p95!, p99: p99! };
      });
    }
    const total = out.reduce((a, x) => a + x.count * (x.avg ?? 0), 0);
    const res = out.map((x) => ({ ...x, impact: total ? (x.count * (x.avg ?? 0)) / total : 0 }));
    const key: Record<typeof sort, (x: TransactionRow) => number> = { impact: (x) => x.impact, count: (x) => x.count, p95: (x) => x.p95 ?? 0, errorRate: (x) => x.errorRate };
    return res.sort((a, b) => key[sort](b) - key[sort](a) || a.name.localeCompare(b.name)).slice(0, limit);
  }

  async samples(q: PerfQuery & { name: string }, order: 'slowest' | 'recent', limit: number): Promise<TransactionSample[]> {
    const p = new Params();
    const r = await rows(this.#ch, `SELECT trace_id, span_id, toUnixTimestamp64Milli(ts) ts_ms, duration_ms, status, http_status, release FROM transactions
      WHERE ${this.#where(q, p)} ORDER BY ${order === 'slowest' ? 'duration_ms DESC' : 'ts DESC'} LIMIT ${Math.min(Math.max(1, limit), 100)}`, p);
    return r.map((x) => ({ traceId: x.trace_id as string, spanId: x.span_id as string, ts: iso(x.ts_ms as number), durationMs: r1(x.duration_ms)!, status: x.status as string, httpStatus: fin(x.http_status), release: nz(x.release) }));
  }

  async statusCodes(q: PerfQuery & { name: string }) {
    const p = new Params();
    const r = await rows(this.#ch, `SELECT http_status, sum(sample_weight) n FROM transactions WHERE ${this.#where(q, p)} GROUP BY http_status ORDER BY n DESC LIMIT 20`, p);
    return r.map((x) => ({ status: fin(x.http_status), count: Math.round(Number(x.n)) }));
  }

  async vitals(q: PerfQuery): Promise<VitalsRow[]> {
    const p = new Params();
    const p75 = (c: string) => `quantileExactInclusive(0.75)(${c}) v_${c}`;
    const r = await rows(this.#ch, `SELECT name, toString(application_id) aid, sum(sample_weight) n, ${['lcp', 'fcp', 'cls', 'inp', 'ttfb'].map(p75).join(', ')}
      FROM transactions WHERE ${this.#where({ ...q, ops: q.ops?.length ? q.ops : ['pageload', 'navigation'] }, p)}
      GROUP BY name, application_id ORDER BY n DESC LIMIT 200`, p);
    return r.map((x) => {
      const cls = fin(x.v_cls);
      return { name: x.name as string, applicationId: nz(x.aid), count: Math.round(Number(x.n)), lcp: r1(fin(x.v_lcp)), fcp: r1(fin(x.v_fcp)), cls: cls === null ? null : Math.round(cls * 1000) / 1000, inp: r1(fin(x.v_inp)), ttfb: r1(fin(x.v_ttfb)) };
    });
  }

  async trace(organizationId: string, traceId: string): Promise<{ transactions: TraceTransaction[]; spans: TraceSpan[] }> {
    const args = { o: organizationId, t: traceId };
    const [t, s] = await Promise.all([
      rows(this.#ch, `SELECT *, toString(project_id) pid, toString(application_id) aid, toString(event_id) eid, toUnixTimestamp64Milli(ts) ts_ms
        FROM transactions WHERE organization_id = {o:UUID} AND trace_id = {t:String} ORDER BY ts LIMIT 500`, args),
      rows(this.#ch, `SELECT *, toString(project_id) pid, toUnixTimestamp64Milli(ts) ts_ms FROM spans FINAL WHERE organization_id = {o:UUID} AND trace_id = {t:String} ORDER BY ts LIMIT 10000`, args),
    ]);
    return {
      transactions: t.map((r) => ({
        projectId: r.pid as string, applicationId: nz(r.aid), eventId: r.eid as string, spanId: r.span_id as string, parentSpanId: nz(r.parent_span_id),
        ts: iso(r.ts_ms as number), durationMs: r1(r.duration_ms)!, name: r.name as string, op: r.op as string, status: r.status as string,
        httpMethod: nz(r.http_method), httpStatus: fin(r.http_status), service: nz(r.service), environment: r.environment as string, release: nz(r.release),
        measurements: { lcp: r1(fin(r.lcp)), fcp: r1(fin(r.fcp)), ttfb: r1(fin(r.ttfb)), inp: r1(fin(r.inp)), cls: fin(r.cls) },
      })),
      spans: s.map((r) => ({
        projectId: r.pid as string,
        transactionSpanId: r.transaction_span_id as string, spanId: r.span_id as string, parentSpanId: r.parent_span_id as string, ts: iso(r.ts_ms as number),
        durationMs: r1(r.duration_ms)!, op: r.op as string, description: nz(r.description), status: nz(r.status),
        data: r.data ? (JSON.parse(r.data as string) as Record<string, unknown>) : null,
      })),
    };
  }

  async rollupHour(hour: Date): Promise<void> {
    const start = Math.floor(hour.getTime() / HOUR) * HOUR;
    const p = new Params();
    await this.#ch.command({
      query: `INSERT INTO transactions_1h (organization_id, project_id, environment, name, op, application_id, hour, bucket, count, errors, duration_sum, version)
        SELECT organization_id, project_id, environment, name, op, ifNull(application_id, toUUID('${NO_APPLICATION}')) app, toDateTime(${p.time(start)}), ${BUCKET_SQL} b,
          sum(sample_weight), sumIf(sample_weight, is_error), sum(duration_ms * sample_weight), ${p.add(Date.now(), 'UInt64')}
        FROM transactions WHERE ts >= ${p.time(start)} AND ts < ${p.time(start + HOUR)}
        GROUP BY organization_id, project_id, environment, name, op, app, b`,
      query_params: p.values,
    });
  }
}
