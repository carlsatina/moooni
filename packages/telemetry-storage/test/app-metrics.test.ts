import { describe, expect, it } from 'vitest';
import { aggregate, increments, quantile, quantileOf, seriesKey, shapeOf, type AppMetricRow, type AppMetricSeriesInfo } from '../src/app-metrics.ts';

const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
const M = 60_000;
const row = (series: string, minute: number, p: Partial<AppMetricRow>): AppMetricRow => ({
  series,
  ts: T0 + minute * M,
  start: null,
  type: 'sum',
  temporality: 'cumulative',
  monotonic: true,
  value: null,
  count: null,
  sum: null,
  min: null,
  max: null,
  bounds: null,
  buckets: null,
  ...p,
});
const info = (series: string, attributes: Record<string, string> = {}, service = 'api'): AppMetricSeriesInfo => ({ series, service, environment: 'prod', hostId: '', attributes });
const values = (r: ReturnType<typeof aggregate>, group = '') => r.groups.find((g) => g.group === group)!.points.map((p) => p.value);

describe('series identity', () => {
  it('does not depend on attribute order', () => {
    expect(seriesKey('m', 's', 'e', 'h', { a: '1', b: '2' })).toBe(seriesKey('m', 's', 'e', 'h', { b: '2', a: '1' }));
    expect(seriesKey('m', 's', 'e', 'h', { a: '1' })).not.toBe(seriesKey('m', 's2', 'e', 'h', { a: '1' }));
  });
  it('reads up-down counters with cumulative values as levels', () => {
    expect(shapeOf({ type: 'sum', temporality: 'cumulative', monotonic: false })).toBe('gauge');
    expect(shapeOf({ type: 'sum', temporality: 'delta', monotonic: false })).toBe('counter');
    expect(shapeOf({ type: 'sum', temporality: 'cumulative', monotonic: true })).toBe('counter');
  });
});

describe('counter increments', () => {
  const start = T0 - 3600_000;
  it('takes differences and handles resets', () => {
    const pts = [
      row('a', 0, { start, value: 100 }),
      row('a', 1, { start, value: 130 }),
      row('a', 2, { start, value: 160 }),
      // Process restarted: new start, value from zero.
      row('a', 3, { start: T0 + 2.5 * M, value: 5 }),
      row('a', 4, { start: T0 + 2.5 * M, value: 25 }),
      // Reset without a start time: value went down.
      row('a', 5, { start: null, value: 3 }),
    ];
    expect(increments(pts, T0).map((i) => i.value)).toEqual([30, 30, 5, 20, 3]);
  });
  it('counts a first point whole only when its counter started inside the window', () => {
    expect(increments([row('a', 1, { start: T0 + 30_000, value: 7 })], T0).map((i) => i.value)).toEqual([7]);
    expect(increments([row('a', 1, { start: T0 - M, value: 7 })], T0)).toEqual([]);
  });
  it('takes delta points as they are', () => {
    expect(increments([row('a', 0, { temporality: 'delta', value: 4 }), row('a', 1, { temporality: 'delta', value: 2 })], T0).map((i) => i.value)).toEqual([4, 2]);
  });
});

describe('aggregate', () => {
  it('turns cumulative counters into rates and increases per bucket, summed across series', () => {
    const start = T0 - 3600_000;
    // Two series, 1 point per minute, +60 and +120 per minute; the query starts at minute 1 with a baseline before it.
    const rows = [0, 1, 2, 3, 4].flatMap((m) => [row('a', m, { start, value: 1000 + 60 * m }), row('b', m, { start, value: 5000 + 120 * m })]);
    rows.sort((x, y) => x.series.localeCompare(y.series) || x.ts - y.ts);
    const series = [info('a', { route: '/a' }), info('b', { route: '/b' })];
    const opts = { from: T0 + 0.5 * M, to: T0 + 4.5 * M, stepSec: 120, series };
    const rate = aggregate(rows, { ...opts, agg: 'rate' });
    expect(rate.shape).toBe('counter');
    // Buckets [0.5, 2.5) and [2.5, 4.5) minutes: points at minutes 1, 2 and 3, 4: 2 × (60 + 120) per 120 s.
    expect(values(rate)).toEqual([3, 3]);
    expect(values(aggregate(rows, { ...opts, agg: 'increase' }))).toEqual([360, 360]);
    const byRoute = aggregate(rows, { ...opts, agg: 'increase', groupBy: 'route' });
    expect(byRoute.groups.map((g) => g.group)).toEqual(['/b', '/a']); // largest first
    expect(values(byRoute, '/a')).toEqual([120, 120]);
  });

  it('averages gauges per series, then combines series', () => {
    const g = (s: string, m: number, value: number) => row(s, m, { type: 'gauge', temporality: '', monotonic: false, value });
    const rows = [g('a', 0, 10), g('a', 1, 20), g('b', 0, 100), g('b', 1, 100)];
    const series = [info('a'), info('b')];
    const opts = { from: T0, to: T0 + 2 * M, stepSec: 120, series };
    expect(values(aggregate(rows, { ...opts, agg: 'avg' }))).toEqual([57.5]); // (15 + 100) / 2
    expect(values(aggregate(rows, { ...opts, agg: 'sum' }))).toEqual([115]);
    expect(values(aggregate(rows, { ...opts, agg: 'max' }))).toEqual([100]);
    expect(values(aggregate(rows, { ...opts, agg: 'min' }))).toEqual([10]);
    // Empty buckets of a gauge are gaps, not zeros.
    expect(values(aggregate(rows, { ...opts, to: T0 + 4 * M, agg: 'avg' }))).toEqual([57.5, null]);
  });

  it('computes percentiles from cumulative histograms', () => {
    const bounds = [10, 50, 100];
    const h = (m: number, buckets: number[], sum: number) => row('h', m, { type: 'histogram', start: T0 - M, count: buckets.reduce((a, b) => a + b, 0), sum, bounds, buckets });
    // Between minute 0 and 1: 90 requests ≤ 10 ms, 10 in (50, 100].
    const rows = [h(0, [5, 0, 0, 0], 25), h(1, [95, 0, 10, 0], 25 + 450 + 800)];
    const opts = { from: T0 + 0.5 * M, to: T0 + 1.5 * M, stepSec: 60, series: [info('h')] };
    expect(values(aggregate(rows, { ...opts, agg: 'p50' }))[0]).toBeCloseTo(5.56, 1); // 45th of 90 in [0, 10]
    expect(values(aggregate(rows, { ...opts, agg: 'p99' }))[0]).toBeCloseTo(95, 0);
    expect(values(aggregate(rows, { ...opts, agg: 'avg' }))[0]).toBeCloseTo(12.5, 5);
    expect(values(aggregate(rows, { ...opts, agg: 'rate' }))[0]).toBeCloseTo(100 / 60, 5);
  });

  it('limits the number of groups and ignores unknown series', () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(`s${i}`, 1, { temporality: 'delta', value: i + 1 }));
    const series = rows.map((r, i) => info(r.series, { k: String(i) }));
    const r = aggregate(rows, { from: T0, to: T0 + 2 * M, stepSec: 120, agg: 'increase', series, groupBy: 'k', maxGroups: 3 });
    expect(r.truncated).toBe(true);
    expect(r.groups.map((g) => g.group)).toEqual(['11', '10', '9']);
    expect(aggregate(rows, { from: T0, to: T0 + 2 * M, stepSec: 120, agg: 'increase', series: [series[0]!] }).groups[0]!.points[0]!.value).toBe(1);
  });
});

describe('quantile', () => {
  it('interpolates within buckets and uses min and max for the open ends', () => {
    expect(quantile([10, 20], [0, 10, 0], 0.5, null, null)).toBe(15);
    expect(quantile([10, 20], [0, 0, 10], 0.5, null, 40)).toBe(30);
    expect(quantile([10, 20], [10, 0, 0], 1, 2, 8)).toBe(8);
    expect(quantile([10], [0, 0], 0.5, null, null)).toBeNull();
  });
});

describe('quantile across bucket layouts', () => {
  it('combines histograms whose bounds differ', () => {
    // 4 values in (0, 10] and 1 value in (100, 200]: p50 is in the first range, p99 in the second.
    const pieces = [{ bounds: [10, 20], buckets: [4, 0, 0] }, { bounds: [100, 200], buckets: [0, 1, 0] }];
    expect(quantileOf(pieces, 0.5, 0, 200)!).toBeCloseTo(6.25, 3);
    expect(quantileOf(pieces, 0.99, 0, 200)!).toBeGreaterThan(190);
    expect(quantileOf([pieces[0]!], 0.5, null, null)).toBe(quantile([10, 20], [4, 0, 0], 0.5, null, null));
  });
  it('keeps both layouts when aggregating delta histograms', () => {
    const h = (m: number, bounds: number[], buckets: number[]) =>
      row('h', m, { type: 'histogram', temporality: 'delta', count: buckets.reduce((a, b) => a + b, 0), sum: 0, bounds, buckets, max: 1600 });
    const rows = [h(0, [128, 256, 512, 1024], [1, 1, 1, 1, 0]), h(1, [1024, 2048], [0, 1, 0])];
    const r = aggregate(rows, { from: T0, to: T0 + 2 * M, stepSec: 120, agg: 'p99', series: [info('h')] });
    expect(r.groups[0]!.points[0]!.value!).toBeGreaterThan(1400);
  });
});
