import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, createCtx, createKey, createProject, drain, ingest, setupAdmin, type Ctx, type Session } from './helpers.ts';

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
    expect(vitals).toEqual([{ name: '/checkout', count: 1, lcp: 1200, fcp: 600, cls: 0.05, inp: null, ttfb: 120 }]);
    const backend = (await perf('transactions', '?kind=backend')).json().data.map((x: { name: string }) => x.name).sort();
    expect(backend).toEqual(['GET /stock', 'POST /api/checkout']);
    // Unknown trace / other organization → 404.
    expect((await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/traces/${hex(16)}`)).statusCode).toBe(404);
  });

  it('rejects transactions without W3C ids and stores replays once', async () => {
    const bad = { ...tx('GET /x', 1), trace_id: 'nope' };
    const r = await ingest(ctx, token, [bad], { path: 'traces' });
    expect(r.json().rejected[0].reason).toBe('trace_ids_required');
    const ev = tx('GET /x', 1, { spans: [{ span_id: hex(8), parent_span_id: hex(8), op: 'db', start_offset_ms: 0, duration_ms: 1 }] });
    await send([ev]);
    await send([ev]);
    const { rows } = await ctx.s.pool.query('SELECT (SELECT count(*) FROM telemetry.transactions)::int t, (SELECT count(*) FROM telemetry.spans)::int s');
    expect(rows[0]).toEqual({ t: 1, s: 1 });
  });
});
