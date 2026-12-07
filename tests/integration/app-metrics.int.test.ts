import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { AggregationType, InstrumentType, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { OTLPMetricExporter as ProtoMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { AggregationTemporalityPreference, OTLPMetricExporter as JsonMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { NodeClient } from '../../packages/sdk-node/src/index.ts';
import { PASSWORD, call, createCtx, createKey, createProject, drain, login, setupAdmin, telemetryRows, type Ctx, type Session } from './helpers.ts';

/** OpenTelemetry metrics (ADR 0046), sent with the official OpenTelemetry JS SDK exporters. */
let ctx: Ctx;
let base: string;
let s: Session;
let project: string;
let token: string;

beforeAll(async () => {
  ctx = await createCtx();
  base = `${await ctx.app.listen({ port: 0, host: '127.0.0.1' })}/api/v1/ingest/otlp`;
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  token = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 50_000 })).token;
});

function meter(service: string, kind: 'proto' | 'json-delta-exponential') {
  const opts = { url: `${base}/v1/metrics`, headers: { authorization: `Bearer ${token}` } };
  const exporter =
    kind === 'proto'
      ? new ProtoMetricExporter(opts)
      : new JsonMetricExporter({
          ...opts,
          temporalityPreference: AggregationTemporalityPreference.DELTA,
          aggregationPreference: (t) => (t === InstrumentType.HISTOGRAM ? { type: AggregationType.EXPONENTIAL_HISTOGRAM } : { type: AggregationType.DEFAULT }),
        });
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
  const provider = new MeterProvider({
    resource: resourceFromAttributes({ 'service.name': service, 'deployment.environment.name': 'production', 'host.name': 'web-1' }),
    readers: [reader],
  });
  return { m: provider.getMeter('app'), flush: () => reader.forceFlush(), close: () => provider.shutdown() };
}

const q = (path: string, query: Record<string, string | string[]>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) for (const x of [v].flat()) sp.append(k, x);
  return call(ctx, s, 'GET', `/api/v1/projects/${project}/${path}?${sp}`);
};
const range = () => ({ from: new Date(Date.now() - 3600_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() });
const total = (g: { points: { value: number | null }[] }) => g.points.reduce((n, p) => n + (p.value ?? 0), 0);

describe('OpenTelemetry metrics', () => {
  it('stores cumulative counters, histograms, gauges and up-down counters (protobuf) and charts them', async () => {
    const { m, flush, close } = meter('checkout', 'proto');
    const requests = m.createCounter('http.server.requests', { unit: '{request}' });
    const duration = m.createHistogram('http.server.request.duration', { unit: 'ms' });
    const queue = m.createGauge('queue.depth');
    const active = m.createUpDownCounter('db.client.connections.usage');
    requests.add(10, { 'http.route': '/pay' });
    requests.add(5, { 'http.route': '/cart' });
    for (const v of [3, 4, 4, 6, 8, 9, 30, 40, 200, 300]) duration.record(v, { 'http.route': '/pay' });
    queue.record(7, { queue: 'mail' });
    active.add(4);
    await flush();
    requests.add(20, { 'http.route': '/pay' });
    queue.record(9, { queue: 'mail' });
    active.add(-1);
    await flush();
    await close();
    await drain(ctx);

    const rows = await telemetryRows(ctx, 'app_metrics', { projectId: project });
    expect(rows.length).toBeGreaterThanOrEqual(8);
    expect(new Set(rows.map((r) => r.service))).toEqual(new Set(['checkout']));
    // Never registered as a server.
    expect(await ctx.s.prisma.server.count()).toBe(0);

    const catalog = (await q('app-metrics', range())).json().data;
    expect(catalog.map((x: { name: string; shape: string }) => [x.name, x.shape])).toEqual([
      ['db.client.connections.usage', 'gauge'],
      ['http.server.request.duration', 'histogram'],
      ['http.server.requests', 'counter'],
      ['queue.depth', 'gauge'],
    ]);
    expect(catalog.find((x: { name: string }) => x.name === 'http.server.requests')).toMatchObject({ unit: '{request}', series: 2, services: ['checkout'], aggregations: ['rate', 'increase'] });

    const attrs = (await q('app-metrics/attributes', { ...range(), name: 'http.server.requests' })).json();
    expect(attrs.series).toBe(2);
    expect(attrs.data).toEqual(
      expect.arrayContaining([
        { key: 'service', values: [{ value: 'checkout', series: 2 }] },
        { key: 'host', values: [{ value: 'web-1', series: 2 }] },
        { key: 'http.route', values: expect.arrayContaining([{ value: '/pay', series: 1 }, { value: '/cart', series: 1 }]) },
      ]),
    );

    // The counter started inside the range, so its first export counts whole: /pay 10 + 20, /cart 5.
    const inc = (await q('app-metrics/query', { ...range(), name: 'http.server.requests', agg: 'increase', groupBy: 'http.route' })).json();
    expect(inc).toMatchObject({ shape: 'counter', agg: 'increase', stepSeconds: 60, series: 2, truncated: false });
    expect(inc.groups.map((g: { group: string }) => g.group)).toEqual(['/pay', '/cart']);
    expect(inc.groups.map(total)).toEqual([30, 5]);
    const filtered = (await q('app-metrics/query', { ...range(), name: 'http.server.requests', agg: 'increase', filter: 'http.route=/cart' })).json();
    expect(filtered.groups.map(total)).toEqual([5]);
    const rate = (await q('app-metrics/query', { ...range(), name: 'http.server.requests', agg: 'rate' })).json();
    expect(total(rate.groups[0]) * 60).toBeCloseTo(35, 5);

    const p50 = (await q('app-metrics/query', { ...range(), name: 'http.server.request.duration', agg: 'p50' })).json();
    const v50 = p50.groups[0].points.find((p: { value: number | null }) => p.value !== null).value;
    // Median of 3,4,4,6,8,9,30,40,200,300 is between 8 and 9; with the SDK's default buckets (…, 5, 10, 25, …) it lands in (5, 10].
    expect(v50).toBeGreaterThan(5);
    expect(v50).toBeLessThanOrEqual(10);
    const avg = (await q('app-metrics/query', { ...range(), name: 'http.server.request.duration', agg: 'avg' })).json();
    expect(avg.groups[0].points.find((p: { value: number | null }) => p.value !== null).value).toBeCloseTo(60.4, 5);

    const gauge = (await q('app-metrics/query', { ...range(), name: 'queue.depth', agg: 'max' })).json();
    expect(Math.max(...gauge.groups[0].points.map((p: { value: number | null }) => p.value ?? 0))).toBe(9);
    const updown = (await q('app-metrics/query', { ...range(), name: 'db.client.connections.usage', agg: 'min' })).json();
    expect(updown.shape).toBe('gauge');
    expect(Math.min(...updown.groups[0].points.filter((p: { value: number | null }) => p.value !== null).map((p: { value: number }) => p.value))).toBe(3);

    expect((await q('app-metrics/query', { ...range(), name: 'http.server.requests', agg: 'p99' })).statusCode).toBe(400);
    expect((await q('app-metrics/query', { ...range(), name: 'nothing.here' })).json().groups).toEqual([]);
  });

  it('accepts delta temporality and exponential histograms (JSON)', async () => {
    const { m, flush, close } = meter('worker', 'json-delta-exponential');
    const jobs = m.createCounter('jobs.processed');
    const size = m.createHistogram('payload.size', { unit: 'By' });
    jobs.add(3, { queue: 'mail' });
    for (const v of [100, 200, 400, 800]) size.record(v);
    await flush();
    jobs.add(4, { queue: 'mail' });
    size.record(1600);
    await flush();
    await close();
    await drain(ctx);

    const rows = await telemetryRows(ctx, 'app_metrics', { projectId: project });
    expect(rows.find((r) => r.name === 'jobs.processed')?.temporality).toBe('delta');
    const inc = (await q('app-metrics/query', { ...range(), name: 'jobs.processed', agg: 'increase' })).json();
    expect(inc.groups.map(total)).toEqual([7]);
    const hist = (await q('app-metrics/query', { ...range(), name: 'payload.size', agg: 'rate' })).json();
    expect(total(hist.groups[0]) * hist.stepSeconds).toBeCloseTo(5, 5);
    const p99 = (await q('app-metrics/query', { ...range(), name: 'payload.size', agg: 'p99' })).json();
    const v = p99.groups[0].points.find((p: { value: number | null }) => p.value !== null).value;
    // Exponential buckets: within a few percent of the largest value.
    expect(v).toBeGreaterThan(1400);
    expect(v).toBeLessThanOrEqual(1600);
  });

  it('accepts application metrics from the Node SDK (delta counters, histograms, gauges; ADR 0053)', async () => {
    const endpoint = base.replace(/\/api\/v1\/ingest\/otlp$/, '');
    const c = new NodeClient({ endpoint, apiKey: token, service: 'pos-api', environment: 'production', hostId: 'web-1', captureUnhandled: false, processMetrics: false, tracePropagation: false });
    const sales = c.counter('sales.completed', { unit: '{sale}' });
    const checkout = c.histogram('checkout.duration', { unit: 'ms' });
    const open = c.gauge('registers.open');
    sales.add(2, { payment_method: 'cash' });
    sales.add(1, { payment_method: 'card' });
    for (const v of [20, 40, 60, 80, 400]) checkout.record(v);
    open.set(3);
    await c.flush();
    sales.add(4, { payment_method: 'cash' });
    open.set(5);
    await c.close();
    await drain(ctx);

    const rows = await telemetryRows(ctx, 'app_metrics', { projectId: project });
    expect(rows.find((r) => r.name === 'sales.completed')).toMatchObject({ temporality: 'delta', service: 'pos-api' });
    expect(await ctx.s.prisma.server.count()).toBe(0);
    const catalog = (await q('app-metrics', range())).json().data;
    expect(catalog.map((x: { name: string; shape: string }) => [x.name, x.shape])).toEqual([
      ['checkout.duration', 'histogram'],
      ['registers.open', 'gauge'],
      ['sales.completed', 'counter'],
    ]);
    const inc = (await q('app-metrics/query', { ...range(), name: 'sales.completed', agg: 'increase', groupBy: 'payment_method' })).json();
    expect(inc.groups.map((g: { group: string }) => g.group)).toEqual(['cash', 'card']);
    expect(inc.groups.map(total)).toEqual([6, 1]);
    const p50 = (await q('app-metrics/query', { ...range(), name: 'checkout.duration', agg: 'p50' })).json();
    const v50 = p50.groups[0].points.find((p: { value: number | null }) => p.value !== null).value;
    expect(v50).toBeGreaterThan(50); // median 60, in the (50, 75] bucket
    expect(v50).toBeLessThanOrEqual(75);
    const gauge = (await q('app-metrics/query', { ...range(), name: 'registers.open', agg: 'max' })).json();
    expect(Math.max(...gauge.groups[0].points.map((p: { value: number | null }) => p.value ?? 0))).toBe(5);
  });

  it('stores a retried export once, refuses summaries, and keeps metrics to their project', async () => {
    const now = Date.now();
    const body = {
      resourceMetrics: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'billing' } }] },
          scopeMetrics: [
            {
              metrics: [
                { name: 'invoices.created', sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ timeUnixNano: `${now}000000`, asInt: '2' }] } },
                { name: 'latency', summary: { dataPoints: [{ timeUnixNano: `${now}000000`, count: '1', sum: 1 }] } },
              ],
            },
          ],
        },
      ],
    };
    const post = () => fetch(`${base}/v1/metrics`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const first = await post();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ partialSuccess: { rejectedDataPoints: '1', errorMessage: 'summary metrics are not supported' } });
    await post();
    await drain(ctx);
    const inc = (await q('app-metrics/query', { ...range(), name: 'invoices.created', agg: 'increase' })).json();
    expect(inc.groups.map(total)).toEqual([2]);

    // A browser key may not send metrics: every point is rejected (not retryable), as partial success (ADR 0025).
    const browser = (await createKey(ctx, s, { type: 'BROWSER_INGEST', projectId: project })).token;
    const denied = await fetch(`${base}/v1/metrics`, { method: 'POST', headers: { authorization: `Bearer ${browser}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(denied.status).toBe(200);
    expect((await denied.json()).partialSuccess).toMatchObject({ rejectedDataPoints: '2', errorMessage: expect.stringContaining('event_type_not_allowed') });

    // Viewers read them; another organization's administrator does not see the project.
    await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'viewer@example.com', name: 'V', role: 'VIEWER', password: PASSWORD });
    const viewer = await login(ctx, 'viewer@example.com');
    expect((await call(ctx, viewer, 'GET', `/api/v1/projects/${project}/app-metrics`)).json().data).toHaveLength(1);
    const other = await call(ctx, s, 'POST', '/api/v1/organizations', { name: 'Other' });
    await call(ctx, s, 'POST', `/api/v1/organizations/${other.json().data.id}/members`, { email: 'outsider@example.com', name: 'O', role: 'ADMIN', password: PASSWORD });
    const outsider = await login(ctx, 'outsider@example.com');
    expect((await call(ctx, outsider, 'GET', `/api/v1/projects/${project}/app-metrics`)).statusCode).toBe(404);
    expect((await call(ctx, null, 'GET', `/api/v1/projects/${project}/app-metrics`)).statusCode).toBe(401);
    expect((await q('app-metrics', { from: new Date(now - 40 * 86_400_000).toISOString() })).statusCode).toBe(400);

    // Deleting the project deletes its metrics.
    expect((await call(ctx, s, 'DELETE', `/api/v1/projects/${project}`)).statusCode).toBe(204);
    expect(await telemetryRows(ctx, 'app_metrics', { projectId: project })).toEqual([]);
  });
});
