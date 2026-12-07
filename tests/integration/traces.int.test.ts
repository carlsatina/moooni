import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, createCtx, createKey, createProject, drain, ingest, setupAdmin, type Ctx, type Session, telemetryRows } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let token: string;

beforeAll(async () => {
  ctx = await createCtx({ TRACES_MAX_NAMES_PER_PROJECT: '20' });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  token = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 50_000 })).token;
});

const hex = (n: number) => randomBytes(n).toString('hex');
function tx(name: string, duration: number, opts: { ts?: number; status?: string; http?: number; op?: string; trace?: string; parent?: string; span?: string; rate?: number; spans?: unknown[]; measurements?: Record<string, number> } = {}) {
  return {
    event_type: 'TRANSACTION',
    event_id: randomUUID(),
    timestamp: new Date(opts.ts ?? Date.now() - 60_000).toISOString(),
    trace_id: opts.trace ?? hex(16),
    span_id: opts.span ?? hex(8),
    service: 'api',
    environment: 'production',
    data: {
      name,
      op: opts.op ?? 'http.server',
      duration_ms: duration,
      status: opts.status ?? 'ok',
      ...(opts.parent ? { parent_span_id: opts.parent } : {}),
      ...(opts.rate ? { sample_rate: opts.rate } : {}),
      ...(opts.http ? { http: { method: 'GET', status_code: opts.http } } : {}),
      ...(opts.spans ? { spans: opts.spans } : {}),
      ...(opts.measurements ? { measurements: opts.measurements } : {}),
    },
  };
}
const send = async (events: unknown[]) => {
  for (let i = 0; i < events.length; i += 1000) {
    const r = await ingest(ctx, token, events.slice(i, i + 1000), { path: 'traces' });
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json().rejected).toEqual([]);
  }
  await drain(ctx);
};
/** PostgreSQL percentile_cont (linear interpolation). */
function pct(values: number[], p: number) {
  const v = [...values].sort((a, b) => a - b);
  const x = p * (v.length - 1);
  const lo = Math.floor(x);
  return v[lo]! + (v[Math.min(lo + 1, v.length - 1)]! - v[lo]!) * (x - lo);
}
const perf = (path: string, q = '') => call(ctx, s, 'GET', `/api/v1/projects/${project}/performance/${path}${q}`);

describe('transactions and traces', () => {
  it('computes exact percentiles, throughput and error rate that match the fixture', async () => {
    // Deterministic pseudo-random latencies (log-normal-ish) for one endpoint, 5 % errors.
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const durations = Array.from({ length: 2000 }, () => Math.round(Math.exp(3 + rnd() * 3) * 10) / 10);
    await send(durations.map((d, i) => tx('GET /api/orders/:id', d, { http: i % 20 === 0 ? 503 : 200, ts: Date.now() - 50 * 60_000 + i * 1000 })));
    const r = (await perf('transaction', `?name=${encodeURIComponent('GET /api/orders/:id')}&from=${new Date(Date.now() - 3_600_000).toISOString()}`)).json().data;
    expect(r.stats.exact).toBe(true);
    expect(r.stats.count).toBe(2000);
    expect(r.stats.errorRate).toBeCloseTo(0.05, 5);
    expect(r.stats.throughput).toBeCloseTo(2000 / 60, 0);
    for (const [k, p] of [['p50', 0.5], ['p75', 0.75], ['p95', 0.95], ['p99', 0.99]] as const) expect(r.stats[k]).toBeCloseTo(pct(durations, p), 0);
    expect(r.slowest[0].durationMs).toBeCloseTo(Math.max(...durations), 0);
    expect(r.statusCodes).toEqual([{ status: 200, count: 1900 }, { status: 503, count: 100 }]);

    // The hourly histogram rollup used for long ranges stays within its ~5 % bucket error.
    await ctx.maintenance.metricRollups();
    const long = (await perf('overview', `?from=${new Date(Date.now() - 4 * 86_400_000).toISOString()}`)).json().data.stats;
    expect(long.exact).toBe(false);
    expect(long.count).toBe(2000);
    for (const [k, p] of [['p50', 0.5], ['p95', 0.95]] as const) expect(Math.abs(long[k] - pct(durations, p)) / pct(durations, p)).toBeLessThan(0.06);
  });

  it('weights counts by the sample rate', async () => {
    await send(Array.from({ length: 10 }, () => tx('GET /health', 5, { rate: 0.1 })));
    const list = (await perf('transactions')).json().data;
    expect(list[0]).toMatchObject({ name: 'GET /health', count: 100 });
  });

  it('normalizes raw URLs and caps the number of distinct names', async () => {
    await send([tx('GET /users/12345?tab=1', 10), tx('GET /users/9f1c2a3b-1111-4222-8333-444455556666/orders', 10)]);
    const names = (await perf('transactions')).json().data.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(['GET /users/:id', 'GET /users/:id/orders']);
    // 2 names exist; the cap is 20, so 18 more are admitted and the rest fold into '<other>'.
    await send(Array.from({ length: 30 }, (_, i) => tx(`GET /page-${i}`, 10)));
    const list = (await perf('transactions', '?limit=500')).json().data;
    expect(list).toHaveLength(21);
    expect(list.find((t: { name: string }) => t.name === '<other>').count).toBe(12);
  });

  it('serves a cross-service trace with its spans and Web Vitals per page', async () => {
    const trace = hex(16);
    const page = hex(8);
    const fetchSpan = hex(8);
    const api = hex(8);
    const callSpan = hex(8);
    const db = hex(8);
    const t0 = Date.now() - 120_000;
    await send([
      tx('/checkout', 1800, {
        op: 'pageload', trace, span: page, ts: t0, measurements: { lcp: 1200, fcp: 600, ttfb: 120, cls: 0.05 },
        spans: [{ span_id: fetchSpan, parent_span_id: page, op: 'http.client', description: 'POST /api/checkout?token=secret', start_offset_ms: 900, duration_ms: 400 }],
      }),
      tx('POST /api/checkout', 380, {
        trace, span: api, parent: fetchSpan, ts: t0 + 910,
        spans: [{ span_id: callSpan, parent_span_id: api, op: 'http.client', description: 'GET http://inventory/stock', start_offset_ms: 20, duration_ms: 300 }],
      }),
      tx('GET /stock', 280, {
        trace, parent: callSpan, ts: t0 + 935,
        spans: [{ span_id: db, parent_span_id: hex(8), op: 'db.query', description: 'SELECT * FROM stock WHERE sku = $1', start_offset_ms: 10, duration_ms: 250 }],
      }),
    ]);
    const t = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/traces/${trace}`)).json().data;
    expect(t.transactions.map((x: { name: string }) => x.name)).toEqual(['/checkout', 'POST /api/checkout', 'GET /stock']);
    expect(t.transactions[1].parentSpanId).toBe(fetchSpan);
    expect(t.spans).toHaveLength(3);
    expect(t.spans[0].description).toBe('POST /api/checkout'); // query string scrubbed
    expect(t.durationMs).toBe(1800);
    const vitals = (await perf('vitals')).json().data;
    expect(vitals).toEqual([{ name: '/checkout', applicationId: null, applicationName: null, count: 1, lcp: 1200, fcp: 600, cls: 0.05, inp: null, ttfb: 120 }]);
    const backend = (await perf('transactions', '?kind=backend')).json().data.map((x: { name: string }) => x.name).sort();
    expect(backend).toEqual(['GET /stock', 'POST /api/checkout']);
    // Unknown trace / other organization → 404.
    expect((await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/traces/${hex(16)}`)).statusCode).toBe(404);
  });

  it('separates applications of one project, in raw rows and in the hourly rollup', async () => {
    const app = async (name: string, type: string) => {
      const r = await call(ctx, s, 'POST', `/api/v1/projects/${project}/applications`, { name, type });
      expect(r.statusCode, r.body).toBe(201);
      const id = r.json().data.id as string;
      return { id, token: (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, applicationId: id, rateLimitPerSec: 50_000 })).token };
    };
    const [orders, billing] = [await app('Orders API', 'BACKEND'), await app('Billing API', 'BACKEND')];
    const sendAs = async (t: string, events: unknown[]) => {
      const r = await ingest(ctx, t, events, { path: 'traces' });
      expect(r.statusCode, r.body).toBe(202);
    };
    const ts = (i: number) => Date.now() - 40 * 60_000 + i * 1000;
    // The same route in both applications, at very different latencies; the project key (no application) sends one more.
    await sendAs(orders.token, Array.from({ length: 30 }, (_, i) => tx('GET /health', 10, { ts: ts(i) })));
    await sendAs(billing.token, Array.from({ length: 10 }, (_, i) => tx('GET /health', 500, { ts: ts(i), http: i < 5 ? 503 : 200 })));
    await sendAs(billing.token, [tx('/invoices', 900, { op: 'pageload', ts: ts(1), measurements: { lcp: 2000 } })]);
    await sendAs(token, Array.from({ length: 5 }, (_, i) => tx('GET /health', 100, { ts: ts(i) })));
    await drain(ctx);

    type Row = { name: string; applicationId: string | null; applicationName: string | null; count: number; p50: number; errorRate: number };
    const health = async (q: string) =>
      ((await perf('transactions', q)).json().data as Row[]).filter((r) => r.name === 'GET /health').map((r) => [r.applicationName, r.count]).sort();
    // All applications: one row per application, not one blended row.
    expect(await health('')).toEqual([['Billing API', 10], ['Orders API', 30], [null, 5]].sort());
    const only = async (app: string, from = '') => (await perf('overview', `?application=${app}${from}`)).json().data.stats;
    expect(await only(orders.id)).toMatchObject({ exact: true, count: 30, p50: 10, errorRate: 0 });
    expect(await only(billing.id)).toMatchObject({ count: 11, errorRate: 5 / 11 });
    expect(await only('none')).toMatchObject({ count: 5, p50: 100 });
    expect(await health(`?application=${orders.id}`)).toEqual([['Orders API', 30]]);
    const detail = (await perf('transaction', `?name=GET%20/health&application=${billing.id}`)).json().data;
    expect(detail.stats.count).toBe(10);
    expect(detail.statusCodes).toEqual([{ status: 200, count: 5 }, { status: 503, count: 5 }]);
    const vitals = (await perf('vitals', `?application=${billing.id}`)).json().data;
    expect(vitals).toMatchObject([{ name: '/invoices', applicationId: billing.id, applicationName: 'Billing API', lcp: 2000 }]);
    expect((await perf('vitals', `?application=${orders.id}`)).json().data).toEqual([]);

    // Long ranges read the hourly rollup, which keeps the application too.
    await ctx.maintenance.metricRollups();
    const long = `&from=${new Date(Date.now() - 4 * 86_400_000).toISOString()}`;
    expect(await only(orders.id, long)).toMatchObject({ exact: false, count: 30 });
    expect(await only(billing.id, long)).toMatchObject({ exact: false, count: 11 });
    expect(await only('none', long)).toMatchObject({ exact: false, count: 5 });
    expect((await perf('overview', `?${long.slice(1)}`)).json().data.stats.count).toBe(46);
    expect(await health(`?${long.slice(1)}`)).toEqual([['Billing API', 10], ['Orders API', 30], [null, 5]].sort());
    // An application of another project matches nothing; a malformed one is rejected.
    expect((await only('00000000-0000-4000-8000-000000000001')).count).toBe(0);
    expect((await perf('overview', '?application=orders')).statusCode).toBe(400);
  });

  it('rejects transactions without W3C ids and stores replays once', async () => {
    const bad = { ...tx('GET /x', 1), trace_id: 'nope' };
    const r = await ingest(ctx, token, [bad], { path: 'traces' });
    expect(r.json().rejected[0].reason).toBe('trace_ids_required');
    const ev = tx('GET /x', 1, { spans: [{ span_id: hex(8), parent_span_id: hex(8), op: 'db', start_offset_ms: 0, duration_ms: 1 }] });
    await send([ev]);
    await send([ev]);
    expect({ t: (await telemetryRows(ctx, 'transactions')).length, s: (await telemetryRows(ctx, 'spans')).length }).toEqual({ t: 1, s: 1 });
  });
});
