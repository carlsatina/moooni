import { describe, expect, it } from 'vitest';
import { Compile } from 'typebox/compile';
import { MetricDataSchema } from '@moooni/telemetry-schema';
import { exponentialToExplicit, translateMetrics } from '../src/otlp/metrics.ts';
import { MetricsAggregator } from '../../../packages/sdk-node/src/metrics.ts';

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const ns = (ms: number) => `${BigInt(ms) * 1_000_000n}`;
const kv = (key: string, v: unknown) => ({ key, value: typeof v === 'number' ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : typeof v === 'boolean' ? { boolValue: v } : { stringValue: String(v) } });
const resource = { attributes: [kv('service.name', 'checkout'), kv('deployment.environment.name', 'prod'), kv('host.name', 'web-1'), kv('service.version', '1.4.0')] };
const req = (...metrics: unknown[]) => ({ resourceMetrics: [{ resource, scopeMetrics: [{ scope: { name: 'app' }, metrics }] }] });
const valid = Compile(MetricDataSchema);

describe('OTLP metrics translation', () => {
  it('maps gauges, counters and histograms to otel METRIC envelopes', () => {
    const t = translateMetrics(
      req(
        { name: 'queue.depth', unit: '{jobs}', gauge: { dataPoints: [{ timeUnixNano: ns(NOW - 1000), asInt: '42', attributes: [kv('queue', 'mail')] }] } },
        {
          name: 'http.server.requests',
          unit: '{request}',
          sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [{ startTimeUnixNano: ns(NOW - 60_000), timeUnixNano: ns(NOW), asDouble: 17, attributes: [kv('http.route', '/pay'), kv('http.response.status_code', 200)] }] },
        },
        {
          name: 'http.server.request.duration',
          unit: 's',
          histogram: { aggregationTemporality: 1, dataPoints: [{ timeUnixNano: ns(NOW), count: '3', sum: 0.9, min: 0.1, max: 0.5, explicitBounds: [0.25, 0.5], bucketCounts: ['1', '2', '0'] }] },
        },
      ),
      NOW,
    );
    expect(t.dropped).toBe(0);
    expect(t.weights).toEqual([1, 1, 1]);
    const [g, c, h] = t.events as Record<string, any>[];
    expect(g).toMatchObject({ event_type: 'METRIC', service: 'checkout', environment: 'prod', host_id: 'web-1', release: '1.4.0', timestamp: new Date(NOW - 1000).toISOString() });
    expect(g!.data).toEqual({ kind: 'otel', name: 'queue.depth', unit: '{jobs}', type: 'gauge', points: [{ t: NOW - 1000, attrs: { queue: 'mail' }, value: 42 }] });
    expect(c!.data).toMatchObject({ type: 'sum', temporality: 'cumulative', monotonic: true, points: [{ t: NOW, start: NOW - 60_000, value: 17, attrs: { 'http.response.status_code': '200', 'http.route': '/pay' } }] });
    expect(Object.keys(c!.data.points[0].attrs)).toEqual(['http.response.status_code', 'http.route']);
    expect(h!.data).toMatchObject({ type: 'histogram', temporality: 'delta', points: [{ count: 3, sum: 0.9, min: 0.1, max: 0.5, bounds: [0.25, 0.5], buckets: [1, 2, 0] }] });
    for (const e of t.events) expect(valid.Check(e.data), JSON.stringify(e.data)).toBe(true);
  });

  it('derives the same event id for the same export (retries are deduplicated)', () => {
    const body = req({ name: 'm', gauge: { dataPoints: [{ timeUnixNano: ns(NOW), asDouble: 1 }] } });
    expect(translateMetrics(body, NOW).events[0]!.event_id).toBe(translateMetrics(structuredClone(body), NOW).events[0]!.event_id);
    const other = req({ name: 'm', gauge: { dataPoints: [{ timeUnixNano: ns(NOW), asDouble: 2 }] } });
    expect(translateMetrics(other, NOW).events[0]!.event_id).not.toBe(translateMetrics(body, NOW).events[0]!.event_id);
  });

  it('refuses what it cannot store, with reasons for partial success', () => {
    const t = translateMetrics(
      req(
        { name: 'latency', summary: { dataPoints: [{ timeUnixNano: ns(NOW), count: '1', sum: 1 }, { timeUnixNano: ns(NOW), count: '1', sum: 1 }] } },
        { name: 'no.temporality', sum: { dataPoints: [{ timeUnixNano: ns(NOW), asInt: '1' }] } },
        { name: 'old', gauge: { dataPoints: [{ timeUnixNano: ns(NOW - 8 * 86_400_000), asInt: '1' }, { timeUnixNano: ns(NOW + 3600_000), asInt: '1' }] } },
        { name: 'empty', gauge: { dataPoints: [{ timeUnixNano: ns(NOW) }, { timeUnixNano: ns(NOW), asDouble: 1, flags: 1 }] } },
        { name: 'bad.hist', histogram: { aggregationTemporality: 2, dataPoints: [{ timeUnixNano: ns(NOW), count: '2', explicitBounds: [1, 2], bucketCounts: ['1', '1'] }] } },
        { name: '', gauge: { dataPoints: [{ timeUnixNano: ns(NOW), asDouble: 1 }] } },
      ),
      NOW,
    );
    expect(t.events).toEqual([]);
    expect(t.dropped).toBe(2 + 1 + 2 + 2 + 1 + 1);
    expect(t.dropReason).toMatch(/summary metrics are not supported/);
  });

  it('splits large metrics into events of at most 1000 points', () => {
    const dataPoints = Array.from({ length: 2500 }, (_, i) => ({ timeUnixNano: ns(NOW), asDouble: i, attributes: [kv('i', i)] }));
    const t = translateMetrics(req({ name: 'wide', gauge: { dataPoints } }), NOW);
    expect(t.weights).toEqual([1000, 1000, 500]);
    expect(new Set(t.events.map((e) => e.event_id)).size).toBe(3);
  });

  it('keeps at most 32 attributes, as strings', () => {
    const attributes = [...Array.from({ length: 40 }, (_, i) => kv(`k${String(i).padStart(2, '0')}`, 'v')), kv('arr', 1)];
    const t = translateMetrics(req({ name: 'm', gauge: { dataPoints: [{ timeUnixNano: ns(NOW), asDouble: 1, attributes }] } }), NOW);
    const attrs = (t.events[0]!.data as any).points[0].attrs;
    expect(Object.keys(attrs)).toHaveLength(32);
    expect(attrs.arr).toBe('1');
  });
});

describe('exponential histograms', () => {
  it('become explicit buckets with the same counts', () => {
    // scale 0: base 2; offset 1 → buckets (2, 4], (4, 8], (8, 16]
    const h = exponentialToExplicit({ scale: 0, zeroCount: '1', positive: { offset: 1, bucketCounts: ['2', '3', '4'] } })!;
    expect(h.bounds).toEqual([2, 4, 8, 16]);
    expect(h.buckets).toEqual([1, 2, 3, 4, 0]);
  });
  it('lowers the resolution to fit 200 bounds and keeps the total', () => {
    const counts = Array.from({ length: 500 }, () => '1');
    const h = exponentialToExplicit({ scale: 3, positive: { offset: -7, bucketCounts: counts } })!;
    expect(h.bounds.length).toBeLessThanOrEqual(200);
    expect(h.buckets.length).toBe(h.bounds.length + 1);
    expect(h.buckets.reduce((a, b) => a + b, 0)).toBe(500);
    // Still increasing bounds.
    expect(h.bounds.every((b, i) => i === 0 || b > h.bounds[i - 1]!)).toBe(true);
  });
  it('are translated as histograms', () => {
    const t = translateMetrics(
      req({ name: 'size', exponentialHistogram: { aggregationTemporality: 1, dataPoints: [{ timeUnixNano: ns(NOW), count: '3', sum: 12, scale: 1, zeroCount: '0', positive: { offset: 2, bucketCounts: ['1', '2'] } }] } }),
      NOW,
    );
    expect((t.events[0]!.data as any).type).toBe('histogram');
    expect((t.events[0]!.data as any).points[0].buckets).toEqual([0, 1, 2, 0]);
  });
});

// The Node SDK builds the same METRIC kind=otel events itself (ADR 0053); they must pass the server's schema.

describe('Node SDK application metrics', () => {
  it('produce events the server accepts', () => {
    const agg = new MetricsAggregator(() => {}, 60_000);
    agg.collect(Date.now() - 60_000);
    agg.add('sales.completed', { unit: '{sale}' }, 2, { payment_method: 'cash' });
    agg.add('sales.completed', undefined, 1);
    agg.record('checkout.duration', { unit: 'ms' }, 120, { route: 'POST /sales' });
    agg.record('order.amount', { boundaries: [100, 500, 1000] }, 750);
    agg.set('queue.depth', undefined, 3);
    const out = agg.collect();
    expect(out.map((d) => d.type)).toEqual(['sum', 'histogram', 'histogram', 'gauge']);
    for (const d of out) expect(valid.Check(d), JSON.stringify([...valid.Errors(d)][0])).toBe(true);
  });
});
