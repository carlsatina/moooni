import { describe, expect, it } from 'vitest';
import { DEFAULT_BOUNDARIES, MAX_SERIES, MetricsAggregator, normalizeAttributes } from '../src/metrics.ts';

const make = () => {
  const out: Record<string, unknown>[] = [];
  const warnings: string[] = [];
  const agg = new MetricsAggregator((d) => out.push(d), 60_000, (m) => warnings.push(m));
  return { agg, out, warnings };
};
type Point = Record<string, unknown> & { attrs: Record<string, string> };
const points = (d: Record<string, unknown> | undefined) => (d?.points ?? []) as Point[];

describe('application metrics', () => {
  it('sums counters per attribute set as delta points covering the interval', () => {
    const { agg, out } = make();
    agg.collect(1_000); // interval start
    agg.add('sales.completed', { unit: '{sale}' }, 1, { payment_method: 'cash' });
    agg.add('sales.completed', undefined, 2, { payment_method: 'cash' });
    agg.add('sales.completed', undefined, 1, { payment_method: 'card', channel: 'pos' });
    agg.add('sales.completed', undefined, 1);
    const [d] = agg.collect(61_000);
    expect(out).toEqual([d]);
    expect(d).toMatchObject({ kind: 'otel', name: 'sales.completed', unit: '{sale}', type: 'sum', temporality: 'delta', monotonic: true });
    expect(points(d)).toEqual([
      { t: 61_000, start: 1_000, attrs: { payment_method: 'cash' }, value: 3 },
      { t: 61_000, start: 1_000, attrs: { channel: 'pos', payment_method: 'card' }, value: 1 },
      { t: 61_000, start: 1_000, attrs: {}, value: 1 },
    ]);
    // Nothing recorded since: no event, and the next interval starts where this one ended.
    expect(agg.collect(121_000)).toEqual([]);
    agg.add('sales.completed', undefined, 5);
    expect(points(agg.collect(181_000)[0])).toEqual([{ t: 181_000, start: 121_000, attrs: {}, value: 5 }]);
  });

  it('buckets histogram values with (previous, bound] buckets, count, sum, min and max', () => {
    const { agg } = make();
    agg.collect(0);
    for (const v of [0, 3, 5, 7, 12_000]) agg.record('checkout.duration', { unit: 'ms' }, v, { route: 'POST /sales' });
    const [d] = agg.collect(60_000);
    expect(d).toMatchObject({ type: 'histogram', temporality: 'delta', unit: 'ms' });
    expect(d).not.toHaveProperty('monotonic');
    const [p] = points(d);
    expect(p).toMatchObject({ count: 5, sum: 12_015, min: 0, max: 12_000, bounds: DEFAULT_BOUNDARIES });
    const buckets = p!.buckets as number[];
    expect(buckets).toHaveLength(DEFAULT_BOUNDARIES.length + 1);
    expect(buckets.slice(0, 3)).toEqual([1, 2, 1]); // ≤0: 0; (0,5]: 3, 5; (5,10]: 7
    expect(buckets.at(-1)).toBe(1); // above 10 000
    expect(buckets.reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('accepts custom bounds, sorted and deduplicated, and falls back to the defaults when unusable', () => {
    const { agg } = make();
    agg.record('a', { boundaries: [100, 10, 10, 1000] }, 50);
    agg.record('b', { boundaries: [] }, 1);
    const [a, b] = agg.collect();
    expect(points(a)[0]).toMatchObject({ bounds: [10, 100, 1000], buckets: [0, 1, 0, 0] });
    expect(points(b)[0]!.bounds).toEqual(DEFAULT_BOUNDARIES);
  });

  it('reports gauges with their last value every interval', () => {
    const { agg } = make();
    agg.set('queue.depth', undefined, 4);
    agg.set('queue.depth', undefined, 7);
    expect(agg.collect(10)[0]).toEqual({ kind: 'otel', name: 'queue.depth', unit: '', type: 'gauge', points: [{ t: 10, attrs: {}, value: 7 }] });
    expect(points(agg.collect(20)[0])).toEqual([{ t: 20, attrs: {}, value: 7 }]);
    // …but flush/beforeExit only export when something changed, so they cannot loop on gauges.
    expect(agg.collectPending(30)).toEqual([]);
    agg.set('queue.depth', undefined, 1);
    expect(points(agg.collectPending(40)[0])).toEqual([{ t: 40, attrs: {}, value: 1 }]);
  });

  it('normalizes attributes: strings, sorted, null and undefined left out, bounded', () => {
    expect(normalizeAttributes({ b: 2, a: true, c: null, d: undefined, e: 'x'.repeat(300) })).toEqual({ a: 'true', b: '2', e: 'x'.repeat(256) });
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${String(i).padStart(2, '0')}`, i]));
    expect(Object.keys(normalizeAttributes(many))).toHaveLength(32);
    // Same attributes in another order are the same series.
    const { agg } = make();
    agg.add('x', undefined, 1, { a: 1, b: 2 });
    agg.add('x', undefined, 1, { b: 2, a: 1 });
    expect(points(agg.collect()[0])).toHaveLength(1);
  });

  it('ignores bad input and kind clashes, warning once', () => {
    const { agg, warnings } = make();
    agg.add('c', undefined, -1);
    agg.add('c', undefined, -1);
    agg.add('c', undefined, Number.NaN);
    agg.record('h', undefined, Number.POSITIVE_INFINITY);
    agg.add('  ', undefined, 1);
    agg.add('same', undefined, 1);
    agg.record('same', undefined, 1);
    const out = agg.collect();
    expect(out.map((d) => d.name)).toEqual(['same']);
    expect(out[0]).toMatchObject({ type: 'sum' });
    expect(warnings).toHaveLength(4); // c (negative and NaN: one message), h, no name, the clash
  });

  it('caps attribute combinations per metric (one export stays within the 1000 points of one event)', () => {
    const { agg, warnings } = make();
    for (let i = 0; i < MAX_SERIES + 5; i++) agg.add('per.user', undefined, 1, { user: i });
    const out = agg.collect();
    expect(out).toHaveLength(1);
    expect(points(out[0])).toHaveLength(MAX_SERIES);
    expect(warnings.filter((w) => w.includes('attribute combinations'))).toHaveLength(1);
    // Counter series start over after an export, so the next interval may hold new combinations again.
    agg.add('per.user', undefined, 1, { user: 'new' });
    expect(points(agg.collect()[0])).toEqual([expect.objectContaining({ attrs: { user: 'new' }, value: 1 })]);
  });
});
