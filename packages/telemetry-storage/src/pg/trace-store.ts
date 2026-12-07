import type pg from 'pg';
import type { NormalizedEvent, TransactionData } from '@moooni/telemetry-schema';
import type { TenantScope } from '../types.ts';
import { NO_APPLICATION, fromRollupApp, type PerfPoint, type PerfQuery, type PerfStats, type TraceSpan, type TraceStore, type TraceTransaction, type TransactionRow, type TransactionSample, type VitalsRow } from '../trace-types.ts';

const HOUR = 3_600_000;
/** Requests per minute with 4 significant digits (low rates must not round to 0). */
export const rate = (x: number) => Number(x.toPrecision(4));
export const STEPS = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86_400];
/** Latency histogram: bucket b holds durations in [1.1^b − 1, 1.1^(b+1) − 1) ms. */
const BUCKET_SQL = `LEAST(250, floor(ln(duration_ms + 1) / ln(1.1)))::smallint`;
const bucketValue = (b: number) => Math.pow(1.1, b + 0.5) - 1;
const PCTS = [0.5, 0.75, 0.95, 0.99] as const;

export const OTHER_NAME = '<other>';
export const r1 = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);
export const isError = (d: TransactionData) => d.status === 'error' || (d.http?.status_code ?? 0) >= 500;

/** Percentiles from a weighted histogram (bucket → count). */
export function histogramPercentiles(hist: Map<number, number>, ps: readonly number[] = PCTS): (number | null)[] {
  const total = [...hist.values()].reduce((a, b) => a + b, 0);
  if (!total) return ps.map(() => null);
  const sorted = [...hist.entries()].sort((a, b) => a[0] - b[0]);
  return ps.map((p) => {
    let cum = 0;
    for (const [b, n] of sorted) {
      cum += n;
      if (cum >= p * total - 1e-9) return Math.round(bucketValue(b) * 10) / 10;
    }
    return Math.round(bucketValue(sorted.at(-1)![0]) * 10) / 10;
  });
}

interface Opts {
  /** Ranges up to this length whose start is within raw retention are computed exactly from raw rows. */
  rawWindowMs?: number;
  rawRetentionDays?: number;
}

/** PostgreSQL transactions and spans (ADR 0016). */
export class PgTraceStore implements TraceStore {
  readonly #pool: pg.Pool;
  readonly #o: Required<Opts>;
  constructor(pool: pg.Pool, opts: Opts = {}) {
    this.#pool = pool;
    this.#o = { rawWindowMs: 48 * HOUR, rawRetentionDays: 7, ...opts };
  }

  #raw(q: PerfQuery): boolean {
    return q.to.getTime() - q.from.getTime() <= this.#o.rawWindowMs && q.from.getTime() >= Date.now() - this.#o.rawRetentionDays * 24 * HOUR;
  }

  /** WHERE clause for raw rows (`ts`) or the rollup (`hour`). */
  #where(q: PerfQuery, params: unknown[], col: 'ts' | 'hour' = 'ts'): string {
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };
    const from = col === 'hour' ? new Date(Math.floor(q.from.getTime() / HOUR) * HOUR) : q.from;
    const parts = [`organization_id = ${p(q.organizationId)}`, `project_id = ${p(q.projectId)}`, `${col} >= ${p(from)}`, `${col} < ${p(q.to)}`];
    if (q.environment !== undefined) parts.push(`environment = ${p(q.environment)}`);
    if (q.ops?.length) parts.push(`op = ANY(${p(q.ops)})`);
    if (q.excludeOps?.length) parts.push(`op <> ALL(${p(q.excludeOps)})`);
    if (q.name !== undefined) parts.push(`name = ${p(q.name)}`);
    // Raw rows keep NULL for "no application"; the rollup key stores the nil UUID instead.
    if (q.applicationId !== undefined)
      parts.push(col === 'hour' ? `application_id = ${p(q.applicationId ?? NO_APPLICATION)}` : q.applicationId === null ? 'application_id IS NULL' : `application_id = ${p(q.applicationId)}`);
    return parts.join(' AND ');
  }

  async insert(events: NormalizedEvent[]): Promise<number> {
    if (!events.length) return 0;
    const cols: unknown[][] = Array.from({ length: 26 }, () => []);
    for (const e of events) {
      const d = e.data as unknown as TransactionData;
      const m = d.measurements ?? {};
      const row = [
        e.organizationId, e.projectId, e.applicationId, e.eventId, e.traceId, e.spanId, d.parent_span_id ?? null, new Date(e.ts).toISOString(),
        d.duration_ms, d.name, d.op, d.status ?? 'ok', isError(d), d.http?.method ?? null, d.http?.status_code ?? null, e.environment ?? '',
        e.release, e.service, e.sessionId, 1 / (d.sample_rate ?? 1), d.spans?.length ?? 0, m.lcp ?? null, m.fcp ?? null, m.ttfb ?? null, m.inp ?? null, m.cls ?? null,
      ];
      row.forEach((v, i) => cols[i]!.push(v));
    }
    const { rows } = await this.#pool.query<{ event_id: string }>(
      `INSERT INTO telemetry.transactions (organization_id, project_id, application_id, event_id, trace_id, span_id, parent_span_id, ts,
         duration_ms, name, op, status, is_error, http_method, http_status, environment, release, service, session_id, sample_weight,
         span_count, lcp, fcp, ttfb, inp, cls)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::timestamptz[],
         $9::real[], $10::text[], $11::text[], $12::text[], $13::boolean[], $14::text[], $15::smallint[], $16::text[], $17::text[],
         $18::text[], $19::text[], $20::real[], $21::int[], $22::real[], $23::real[], $24::real[], $25::real[], $26::real[])
       ON CONFLICT DO NOTHING RETURNING event_id`,
      cols,
    );
    const stored = new Set(rows.map((r) => r.event_id));
    // Spans only for transactions stored now (a replayed batch does not duplicate them).
    const sp: unknown[][] = Array.from({ length: 12 }, () => []);
    for (const e of events) {
      if (!stored.has(e.eventId)) continue;
      const d = e.data as unknown as TransactionData;
      for (const s of d.spans ?? []) {
        const row = [
          e.organizationId, e.projectId, e.traceId, e.spanId, s.span_id, s.parent_span_id, new Date(e.ts + s.start_offset_ms).toISOString(),
          s.duration_ms, s.op, s.description ?? null, s.status ?? null, s.data ? JSON.stringify(s.data) : null,
        ];
        row.forEach((v, i) => sp[i]!.push(v));
      }
    }
    if (sp[0]!.length)
      await this.#pool.query(
        `INSERT INTO telemetry.spans (organization_id, project_id, trace_id, transaction_span_id, span_id, parent_span_id, ts, duration_ms, op, description, status, data)
         SELECT a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12::jsonb FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[],
           $7::timestamptz[], $8::real[], $9::text[], $10::text[], $11::text[], $12::text[]) AS t(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)`,
        sp,
      );
    return stored.size;
  }

  async resolveNames(scope: TenantScope, names: string[], cap: number): Promise<Map<string, string>> {
    const { projectId } = scope;
    const out = new Map<string, string>();
    const uniq = [...new Set(names)].filter((n) => n !== OTHER_NAME);
    if (names.includes(OTHER_NAME)) out.set(OTHER_NAME, OTHER_NAME);
    if (!uniq.length) return out;
    const { rows } = await this.#pool.query<{ name: string }>(`SELECT name FROM telemetry.transaction_names WHERE project_id = $1 AND name = ANY($2)`, [projectId, uniq]);
    for (const r of rows) out.set(r.name, r.name);
    const unknown = uniq.filter((n) => !out.has(n));
    if (unknown.length) {
      const { rows: c } = await this.#pool.query<{ n: number }>(`SELECT count(*)::int n FROM telemetry.transaction_names WHERE project_id = $1`, [projectId]);
      const room = Math.max(0, cap - c[0]!.n);
      const admit = unknown.slice(0, room);
      if (admit.length) {
        await this.#pool.query(
          `INSERT INTO telemetry.transaction_names (organization_id, project_id, name) SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING`,
          [scope.organizationId, projectId, admit],
        );
        // Admitted (or concurrently admitted by another worker; the cap may be exceeded by a few names then).
        for (const n of admit) out.set(n, n);
      }
      for (const n of unknown) if (!out.has(n)) out.set(n, OTHER_NAME);
    }
    return out;
  }

  async stats(q: PerfQuery): Promise<PerfStats & { exact: boolean }> {
    const minutes = Math.max(1, (q.to.getTime() - q.from.getTime()) / 60_000);
    if (this.#raw(q)) {
      const params: unknown[] = [];
      const { rows } = await this.#pool.query(
        `SELECT coalesce(sum(sample_weight), 0) n, coalesce(sum(sample_weight) FILTER (WHERE is_error), 0) e, avg(duration_ms) a,
                percentile_cont(ARRAY[0.5, 0.75, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms) p
         FROM telemetry.transactions WHERE ${this.#where(q, params)}`,
        params,
      );
      const r = rows[0]!;
      const n = Number(r.n);
      const p = (r.p as number[] | null) ?? [null, null, null, null];
      return { exact: true, count: Math.round(n), throughput: rate(n / minutes), errorRate: n ? Number(r.e) / n : 0, avg: r1(r.a), p50: r1(p[0]), p75: r1(p[1]), p95: r1(p[2]), p99: r1(p[3]) };
    }
    const params: unknown[] = [];
    const { rows } = await this.#pool.query(
      `SELECT bucket, sum(count) n, sum(errors) e, sum(duration_sum) d FROM telemetry.transactions_1h WHERE ${this.#where(q, params, 'hour')} GROUP BY bucket`,
      params,
    );
    const hist = new Map<number, number>();
    let n = 0;
    let e = 0;
    let d = 0;
    for (const r of rows) {
      hist.set(Number(r.bucket), Number(r.n));
      n += Number(r.n);
      e += Number(r.e);
      d += Number(r.d);
    }
    const [p50, p75, p95, p99] = histogramPercentiles(hist);
    return { exact: false, count: Math.round(n), throughput: rate(n / minutes), errorRate: n ? e / n : 0, avg: n ? r1(d / n) : null, p50: p50!, p75: p75!, p95: p95!, p99: p99! };
  }

  async series(q: PerfQuery, maxPoints = 120): Promise<{ stepSeconds: number; points: PerfPoint[] }> {
    const span = (q.to.getTime() - q.from.getTime()) / 1000;
    const raw = this.#raw(q);
    const step = Math.max(raw ? 60 : 3600, STEPS.find((s) => span / s <= maxPoints) ?? 86_400);
    const params: unknown[] = [];
    if (raw) {
      const { rows } = await this.#pool.query(
        `SELECT to_timestamp(floor(extract(epoch FROM ts) / ${step}) * ${step}) b, sum(sample_weight) n, coalesce(sum(sample_weight) FILTER (WHERE is_error), 0) e,
                percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY duration_ms) p
         FROM telemetry.transactions WHERE ${this.#where(q, params)} GROUP BY 1 ORDER BY 1`,
        params,
      );
      return {
        stepSeconds: step,
        points: fillBuckets(q, step, rows.map((r) => ({ ts: (r.b as Date).toISOString(), count: Math.round(Number(r.n)), errors: Math.round(Number(r.e)), p50: r1((r.p as number[])[0]), p95: r1((r.p as number[])[1]) }))),
      };
    }
    const { rows } = await this.#pool.query(
      `SELECT to_timestamp(floor(extract(epoch FROM hour) / ${step}) * ${step}) b, bucket, sum(count) n, sum(errors) e
       FROM telemetry.transactions_1h WHERE ${this.#where(q, params, 'hour')} GROUP BY 1, 2 ORDER BY 1`,
      params,
    );
    const by = new Map<string, { hist: Map<number, number>; n: number; e: number }>();
    for (const r of rows) {
      const k = (r.b as Date).toISOString();
      let x = by.get(k);
      if (!x) by.set(k, (x = { hist: new Map(), n: 0, e: 0 }));
      x.hist.set(Number(r.bucket), Number(r.n));
      x.n += Number(r.n);
      x.e += Number(r.e);
    }
    return {
      stepSeconds: step,
      points: fillBuckets(
        q,
        step,
        [...by.entries()].map(([ts, x]) => {
          const [p50, p95] = histogramPercentiles(x.hist, [0.5, 0.95]);
          return { ts, count: Math.round(x.n), errors: Math.round(x.e), p50: p50!, p95: p95! };
        }),
      ),
    };
  }

  async transactions(q: PerfQuery, sort: 'impact' | 'count' | 'p95' | 'errorRate', limit: number): Promise<TransactionRow[]> {
    const minutes = Math.max(1, (q.to.getTime() - q.from.getTime()) / 60_000);
    let out: Omit<TransactionRow, 'impact'>[];
    const params: unknown[] = [];
    if (this.#raw(q)) {
      const { rows } = await this.#pool.query(
        `SELECT name, op, application_id, sum(sample_weight) n, coalesce(sum(sample_weight) FILTER (WHERE is_error), 0) e, avg(duration_ms) a,
                percentile_cont(ARRAY[0.5, 0.75, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms) p
         FROM telemetry.transactions WHERE ${this.#where(q, params)} GROUP BY name, op, application_id`,
        params,
      );
      out = rows.map((r) => {
        const n = Number(r.n);
        const p = r.p as number[];
        return { name: r.name, op: r.op, applicationId: (r.application_id as string | null) ?? null, count: Math.round(n), throughput: rate(n / minutes), errorRate: n ? Number(r.e) / n : 0, avg: r1(r.a), p50: r1(p[0]), p75: r1(p[1]), p95: r1(p[2]), p99: r1(p[3]) };
      });
    } else {
      const { rows } = await this.#pool.query(
        `SELECT name, op, application_id, bucket, sum(count) n, sum(errors) e, sum(duration_sum) d FROM telemetry.transactions_1h WHERE ${this.#where(q, params, 'hour')} GROUP BY 1, 2, 3, 4`,
        params,
      );
      const by = new Map<string, { name: string; op: string; applicationId: string | null; hist: Map<number, number>; n: number; e: number; d: number }>();
      for (const r of rows) {
        const k = `${r.op}\u0000${r.name}\u0000${r.application_id}`;
        let x = by.get(k);
        if (!x) by.set(k, (x = { name: r.name, op: r.op, applicationId: fromRollupApp(r.application_id), hist: new Map(), n: 0, e: 0, d: 0 }));
        x.hist.set(Number(r.bucket), Number(r.n));
        x.n += Number(r.n);
        x.e += Number(r.e);
        x.d += Number(r.d);
      }
      out = [...by.values()].map((x) => {
        const [p50, p75, p95, p99] = histogramPercentiles(x.hist);
        return { name: x.name, op: x.op, applicationId: x.applicationId, count: Math.round(x.n), throughput: rate(x.n / minutes), errorRate: x.n ? x.e / x.n : 0, avg: x.n ? r1(x.d / x.n) : null, p50: p50!, p75: p75!, p95: p95!, p99: p99! };
      });
    }
    const total = out.reduce((a, x) => a + x.count * (x.avg ?? 0), 0);
    const rows = out.map((x) => ({ ...x, impact: total ? (x.count * (x.avg ?? 0)) / total : 0 }));
    const key: Record<typeof sort, (x: TransactionRow) => number> = { impact: (x) => x.impact, count: (x) => x.count, p95: (x) => x.p95 ?? 0, errorRate: (x) => x.errorRate };
    return rows.sort((a, b) => key[sort](b) - key[sort](a) || a.name.localeCompare(b.name)).slice(0, limit);
  }

  async samples(q: PerfQuery & { name: string }, order: 'slowest' | 'recent', limit: number): Promise<TransactionSample[]> {
    const params: unknown[] = [];
    const { rows } = await this.#pool.query(
      `SELECT trace_id, span_id, ts, duration_ms, status, http_status, release FROM telemetry.transactions WHERE ${this.#where(q, params)}
       ORDER BY ${order === 'slowest' ? 'duration_ms DESC' : 'ts DESC'} LIMIT ${Math.min(Math.max(1, limit), 100)}`,
      params,
    );
    return rows.map((r) => ({ traceId: r.trace_id, spanId: r.span_id, ts: (r.ts as Date).toISOString(), durationMs: r1(r.duration_ms)!, status: r.status, httpStatus: r.http_status, release: r.release }));
  }

  async statusCodes(q: PerfQuery & { name: string }) {
    const params: unknown[] = [];
    const { rows } = await this.#pool.query(
      `SELECT http_status, sum(sample_weight) n FROM telemetry.transactions WHERE ${this.#where(q, params)} GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
      params,
    );
    return rows.map((r) => ({ status: (r.http_status as number | null) ?? null, count: Math.round(Number(r.n)) }));
  }

  async vitals(q: PerfQuery): Promise<VitalsRow[]> {
    const params: unknown[] = [];
    const { rows } = await this.#pool.query(
      `SELECT name, application_id, sum(sample_weight) n,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY lcp) lcp, percentile_cont(0.75) WITHIN GROUP (ORDER BY fcp) fcp,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY cls) cls, percentile_cont(0.75) WITHIN GROUP (ORDER BY inp) inp,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY ttfb) ttfb
       FROM telemetry.transactions WHERE ${this.#where({ ...q, ops: q.ops?.length ? q.ops : ['pageload', 'navigation'] }, params)}
       GROUP BY name, application_id ORDER BY n DESC LIMIT 200`,
      params,
    );
    return rows.map((r) => ({ name: r.name, applicationId: (r.application_id as string | null) ?? null, count: Math.round(Number(r.n)), lcp: r1(r.lcp), fcp: r1(r.fcp), cls: r.cls === null ? null : Math.round(Number(r.cls) * 1000) / 1000, inp: r1(r.inp), ttfb: r1(r.ttfb) }));
  }

  async trace(organizationId: string, traceId: string): Promise<{ transactions: TraceTransaction[]; spans: TraceSpan[] }> {
    const [t, s] = await Promise.all([
      this.#pool.query(`SELECT * FROM telemetry.transactions WHERE trace_id = $1 AND organization_id = $2 ORDER BY ts LIMIT 500`, [traceId, organizationId]),
      this.#pool.query(`SELECT * FROM telemetry.spans WHERE trace_id = $1 AND organization_id = $2 ORDER BY ts LIMIT 10000`, [traceId, organizationId]),
    ]);
    return {
      transactions: t.rows.map((r) => ({
        projectId: r.project_id,
        applicationId: r.application_id,
        eventId: r.event_id,
        spanId: r.span_id,
        parentSpanId: r.parent_span_id,
        ts: (r.ts as Date).toISOString(),
        durationMs: r1(r.duration_ms)!,
        name: r.name,
        op: r.op,
        status: r.status,
        httpMethod: r.http_method,
        httpStatus: r.http_status,
        service: r.service,
        environment: r.environment,
        release: r.release,
        measurements: { lcp: r1(r.lcp), fcp: r1(r.fcp), ttfb: r1(r.ttfb), inp: r1(r.inp), cls: r.cls },
      })),
      spans: s.rows.map((r) => ({
        projectId: r.project_id,
        transactionSpanId: r.transaction_span_id,
        spanId: r.span_id,
        parentSpanId: r.parent_span_id,
        ts: (r.ts as Date).toISOString(),
        durationMs: r1(r.duration_ms)!,
        op: r.op,
        description: r.description,
        status: r.status,
        data: r.data,
      })),
    };
  }

  async rollupHour(hour: Date): Promise<void> {
    const from = new Date(Math.floor(hour.getTime() / HOUR) * HOUR);
    const to = new Date(from.getTime() + HOUR);
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM telemetry.transactions_1h WHERE hour = $1`, [from]);
      await client.query(
        `INSERT INTO telemetry.transactions_1h (organization_id, project_id, environment, name, op, application_id, hour, bucket, count, errors, duration_sum)
         SELECT organization_id, project_id, environment, name, op, coalesce(application_id, '${NO_APPLICATION}'::uuid), $1, ${BUCKET_SQL}, sum(sample_weight),
                coalesce(sum(sample_weight) FILTER (WHERE is_error), 0), sum(duration_ms * sample_weight)
         FROM telemetry.transactions WHERE ts >= $1 AND ts < $2 GROUP BY organization_id, project_id, environment, name, op, 6, 8`,
        [from, to],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

/** Every bucket of the range, in order: empty ones have count 0 and no percentiles (charts show gaps, not lines). */
export function fillBuckets(q: PerfQuery, step: number, points: PerfPoint[]): PerfPoint[] {
  const byTs = new Map(points.map((p) => [Date.parse(p.ts), p]));
  const ms = step * 1000;
  const out: PerfPoint[] = [];
  for (let t = Math.floor(q.from.getTime() / ms) * ms; t < q.to.getTime(); t += ms) out.push(byTs.get(t) ?? { ts: new Date(t).toISOString(), count: 0, errors: 0, p50: null, p95: null });
  return out;
}
