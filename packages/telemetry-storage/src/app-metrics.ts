import { createHash } from 'node:crypto';

/**
 * Application metrics from OpenTelemetry (ADR 0046). Points are stored as received (gauges, delta or cumulative sums,
 * histograms); everything a chart needs (increments, rates, percentiles) is computed at query time by `aggregate`,
 * the same code for both storage drivers.
 */

export type AppMetricType = 'gauge' | 'sum' | 'histogram';

export interface AppMetricInfo {
  name: string;
  type: AppMetricType;
  temporality: 'delta' | 'cumulative' | '';
  monotonic: boolean;
  unit: string;
  /** Distinct series (attribute combinations) seen in the range. */
  series: number;
  services: string[];
  lastSeen: string;
}

export interface AppMetricSeriesInfo {
  series: string;
  service: string;
  environment: string;
  hostId: string;
  attributes: Record<string, string>;
}

/** One stored data point. Times are epoch milliseconds. */
export interface AppMetricRow {
  series: string;
  ts: number;
  start: number | null;
  type: AppMetricType;
  temporality: 'delta' | 'cumulative' | '';
  monotonic: boolean;
  value: number | null;
  count: number | null;
  sum: number | null;
  min: number | null;
  max: number | null;
  bounds: number[] | null;
  buckets: number[] | null;
}

export const GAUGE_AGGS = ['avg', 'min', 'max', 'sum'] as const;
export const COUNTER_AGGS = ['rate', 'increase'] as const;
export const HISTOGRAM_AGGS = ['p50', 'p90', 'p95', 'p99', 'avg', 'rate'] as const;
export type AppMetricAgg = (typeof GAUGE_AGGS)[number] | (typeof COUNTER_AGGS)[number] | (typeof HISTOGRAM_AGGS)[number];

/** How a metric is read: as levels (gauges, up-down counters with cumulative values), as counts, or as distributions. */
export type AppMetricShape = 'gauge' | 'counter' | 'histogram';
export function shapeOf(r: Pick<AppMetricRow, 'type' | 'temporality' | 'monotonic'>): AppMetricShape {
  if (r.type === 'histogram') return 'histogram';
  if (r.type === 'sum' && (r.monotonic || r.temporality === 'delta')) return 'counter';
  return 'gauge';
}
export const aggsFor = (shape: AppMetricShape): readonly AppMetricAgg[] => (shape === 'histogram' ? HISTOGRAM_AGGS : shape === 'counter' ? COUNTER_AGGS : GAUGE_AGGS);

/** Identity of a series: metric name, resource (service, environment, host) and point attributes. */
export function seriesKey(name: string, service: string, environment: string, hostId: string, attributes: Record<string, string>): string {
  const attrs = Object.keys(attributes)
    .sort()
    .map((k) => [k, attributes[k]]);
  return createHash('sha256').update(JSON.stringify([name, service, environment, hostId, attrs])).digest('hex').slice(0, 32);
}

/** Value of a group-by key for a series: a resource field or a point attribute. */
export function groupValue(s: AppMetricSeriesInfo, by: string | undefined): string {
  if (!by) return '';
  if (by === 'service') return s.service;
  if (by === 'environment') return s.environment;
  if (by === 'host') return s.hostId;
  return s.attributes[by] ?? '';
}

/** Whether a series matches every filter (key = value, keys as for groupValue). */
export const matches = (s: AppMetricSeriesInfo, filters: [string, string][]) => filters.every(([k, v]) => groupValue(s, k) === v);

/**
 * Value of the q-quantile from histogram bucket counts (linear within the bucket). The first bucket starts at `min`
 * (or 0, or its upper bound when that is negative); the open last bucket ends at `max` (or the last bound).
 */
export function quantile(bounds: number[], counts: number[], q: number, min: number | null, max: number | null): number | null {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const rank = q * total;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    const c = counts[i]!;
    if (c <= 0) continue;
    if (seen + c >= rank) {
      const lo = i === 0 ? (min ?? Math.min(0, bounds[0] ?? 0)) : bounds[i - 1]!;
      const hi = i < bounds.length ? bounds[i]! : (max ?? bounds[bounds.length - 1] ?? lo);
      const lower = Math.max(lo, min ?? -Infinity);
      const upper = Math.min(hi, max ?? Infinity);
      const v = lower + ((rank - seen) / c) * (upper - lower);
      return Number.isFinite(v) ? v : hi;
    }
    seen += c;
  }
  return max ?? bounds[bounds.length - 1] ?? null;
}

/**
 * Quantile over histogram pieces whose bucket layouts differ (exponential histograms change scale between exports, a
 * service may change its bounds): each bucket is taken as evenly spread over its range, and the value where the
 * combined count reaches the rank is found by bisection.
 */
export function quantileOf(pieces: { bounds: number[]; buckets: number[] }[], q: number, min: number | null, max: number | null): number | null {
  if (pieces.length === 1) return quantile(pieces[0]!.bounds, pieces[0]!.buckets, q, min, max);
  const ranges: { lo: number; hi: number; c: number }[] = [];
  for (const { bounds, buckets } of pieces)
    buckets.forEach((c, i) => {
      if (c <= 0) return;
      let lo = i === 0 ? (min ?? Math.min(0, bounds[0] ?? 0)) : bounds[i - 1]!;
      let hi = i < bounds.length ? bounds[i]! : (max ?? bounds[bounds.length - 1] ?? lo);
      if (min !== null) lo = Math.max(lo, Math.min(min, hi));
      if (max !== null) hi = Math.min(hi, Math.max(max, lo));
      ranges.push({ lo, hi, c });
    });
  const total = ranges.reduce((n, r) => n + r.c, 0);
  if (!total) return null;
  const rank = q * total;
  const below = (v: number) => ranges.reduce((n, r) => n + (v >= r.hi ? r.c : v <= r.lo ? 0 : (r.c * (v - r.lo)) / (r.hi - r.lo)), 0);
  let lo = Math.min(...ranges.map((r) => r.lo));
  let hi = Math.max(...ranges.map((r) => r.hi));
  for (let i = 0; i < 64 && hi - lo > 1e-9 * Math.max(1, Math.abs(hi)); i++) {
    const mid = (lo + hi) / 2;
    if (below(mid) < rank) lo = mid;
    else hi = mid;
  }
  return hi;
}

interface Increment {
  ts: number;
  value?: number;
  count?: number;
  sum?: number;
  min?: number | null;
  max?: number | null;
  bounds?: number[];
  buckets?: number[];
}

const sameBounds = (a: number[] | null, b: number[] | null) => (a ?? []).length === (b ?? []).length && (a ?? []).every((x, i) => x === b![i]);

/**
 * What each point adds since the previous one of the same series (points sorted by time). A cumulative point after a
 * reset (new start time, or a smaller value) counts whole; the first point counts whole only when its counter started
 * at or after `knownFrom` (otherwise its baseline is unknown).
 */
export function increments(points: AppMetricRow[], knownFrom: number): Increment[] {
  const out: Increment[] = [];
  let prev: AppMetricRow | null = null;
  for (const p of points) {
    if (p.temporality !== 'cumulative') {
      out.push({ ts: p.ts, value: p.value ?? undefined, count: p.count ?? undefined, sum: p.sum ?? undefined, min: p.min, max: p.max, bounds: p.bounds ?? undefined, buckets: p.buckets ?? undefined });
      prev = p;
      continue;
    }
    const firstKnown = !prev && p.start !== null && p.start >= knownFrom;
    const whole = firstKnown || (prev !== null && (
      (p.start !== null && prev.start !== null && p.start !== prev.start) ||
      (p.value ?? 0) < (prev.value ?? 0) ||
      (p.count ?? 0) < (prev.count ?? 0)
    ));
    if (whole) out.push({ ts: p.ts, value: p.value ?? undefined, count: p.count ?? undefined, sum: p.sum ?? undefined, bounds: p.bounds ?? undefined, buckets: p.buckets ?? undefined, min: p.min, max: p.max });
    else if (prev) {
      const inc: Increment = { ts: p.ts };
      if (p.value !== null) inc.value = p.value - (prev.value ?? 0);
      if (p.count !== null) {
        inc.count = p.count - (prev.count ?? 0);
        inc.sum = p.sum !== null && prev.sum !== null ? p.sum - prev.sum : undefined;
        // Cumulative min/max cover the whole period: only usable as outer limits.
        inc.min = p.min;
        inc.max = p.max;
        if (p.buckets && prev.buckets && sameBounds(p.bounds, prev.bounds)) {
          inc.bounds = p.bounds ?? [];
          inc.buckets = p.buckets.map((c, i) => Math.max(0, c - (prev!.buckets![i] ?? 0)));
        }
      }
      out.push(inc);
    }
    prev = p;
  }
  return out;
}

export interface AggregateOptions {
  from: number;
  to: number;
  stepSec: number;
  agg: AppMetricAgg;
  /** Series metadata (for grouping); points of series not listed are ignored. */
  series: AppMetricSeriesInfo[];
  groupBy?: string;
  /** Most groups returned, largest first. */
  maxGroups?: number;
}

export interface AggregatedSeries {
  group: string;
  points: { ts: string; value: number | null }[];
}

/**
 * Buckets points (`rows` sorted by series and time, possibly starting before `from` so counters have a baseline) into
 * one line per group.
 */
export function aggregate(rows: AppMetricRow[], o: AggregateOptions): { shape: AppMetricShape; groups: AggregatedSeries[]; truncated: boolean } {
  const step = o.stepSec * 1000;
  const n = Math.max(1, Math.ceil((o.to - o.from) / step));
  const bucketOf = (ts: number) => Math.floor((ts - o.from) / step);
  const meta = new Map(o.series.map((s) => [s.series, s]));
  const shape = shapeOf(rows.at(-1) ?? { type: 'gauge', temporality: '', monotonic: false });

  const bySeries = new Map<string, AppMetricRow[]>();
  for (const r of rows) {
    if (!meta.has(r.series)) continue;
    const list = bySeries.get(r.series) ?? [];
    list.push(r);
    bySeries.set(r.series, list);
  }

  interface Acc { sum: number; n: number; min: number; max: number; count: number; hsum: number; pieces: { bounds: number[]; buckets: number[] }[]; hmin: number | null; hmax: number | null; any: boolean }
  const fresh = (): Acc => ({ sum: 0, n: 0, min: Infinity, max: -Infinity, count: 0, hsum: 0, pieces: [], hmin: null, hmax: null, any: false });
  const groups = new Map<string, Acc[]>();
  const accOf = (g: string, b: number) => {
    let list = groups.get(g);
    if (!list) groups.set(g, (list = Array.from({ length: n }, fresh)));
    return list[b]!;
  };

  for (const [id, points] of bySeries) {
    const g = groupValue(meta.get(id)!, o.groupBy);
    if (shape === 'gauge') {
      // Per series: mean within the bucket; then across series per the aggregation (sum adds the series' means).
      const perBucket = new Map<number, { s: number; c: number; min: number; max: number }>();
      for (const p of points) {
        if (p.ts < o.from || p.ts >= o.to || p.value === null) continue;
        const b = bucketOf(p.ts);
        const x = perBucket.get(b) ?? { s: 0, c: 0, min: Infinity, max: -Infinity };
        x.s += p.value;
        x.c += 1;
        x.min = Math.min(x.min, p.value);
        x.max = Math.max(x.max, p.value);
        perBucket.set(b, x);
      }
      for (const [b, x] of perBucket) {
        const a = accOf(g, b);
        a.sum += x.s / x.c;
        a.n += 1;
        a.min = Math.min(a.min, x.min);
        a.max = Math.max(a.max, x.max);
        a.any = true;
      }
      continue;
    }
    for (const inc of increments(points, o.from)) {
      if (inc.ts < o.from || inc.ts >= o.to) continue;
      const a = accOf(g, bucketOf(inc.ts));
      a.any = true;
      if (shape === 'counter') {
        a.sum += inc.value ?? 0;
        continue;
      }
      a.count += inc.count ?? 0;
      a.hsum += inc.sum ?? 0;
      if (inc.min !== null && inc.min !== undefined) a.hmin = a.hmin === null ? inc.min : Math.min(a.hmin, inc.min);
      if (inc.max !== null && inc.max !== undefined) a.hmax = a.hmax === null ? inc.max : Math.max(a.hmax, inc.max);
      if (inc.buckets && inc.bounds) {
        // Same layout: add the counts; another layout: keep it as its own piece.
        const same = a.pieces.find((p) => sameBounds(p.bounds, inc.bounds!));
        if (same) inc.buckets.forEach((c, i) => (same.buckets[i] = (same.buckets[i] ?? 0) + c));
        else a.pieces.push({ bounds: inc.bounds, buckets: inc.buckets.slice() });
      }
    }
  }

  const valueOf = (a: Acc): number | null => {
    if (!a.any) return shape === 'gauge' ? null : shape === 'counter' ? 0 : o.agg === 'rate' ? 0 : null;
    switch (o.agg) {
      case 'avg':
        return shape === 'histogram' ? (a.count ? a.hsum / a.count : null) : a.sum / a.n;
      case 'min':
        return a.min;
      case 'max':
        return a.max;
      case 'sum':
        return a.sum;
      case 'increase':
        return a.sum;
      case 'rate':
        return (shape === 'histogram' ? a.count : a.sum) / o.stepSec;
      default: {
        const q = Number(o.agg.slice(1)) / 100;
        return a.pieces.length ? quantileOf(a.pieces, q, a.hmin, a.hmax) : null;
      }
    }
  };

  const out = [...groups].map(([group, accs]) => {
    const points = accs.map((a, i) => ({ ts: new Date(o.from + i * step).toISOString(), value: valueOf(a) }));
    const weight = points.reduce((s, p) => s + Math.abs(p.value ?? 0), 0);
    return { group, points, weight };
  });
  out.sort((a, b) => b.weight - a.weight || a.group.localeCompare(b.group));
  const max = o.maxGroups ?? 10;
  return { shape, groups: out.slice(0, max).map(({ group, points }) => ({ group, points })), truncated: out.length > max };
}
