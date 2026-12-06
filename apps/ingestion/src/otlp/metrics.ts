import { LIMITS } from '@moooni/telemetry-schema';
import { attrs, clean, nanosToMs, resourceFields, stableId, type Translated } from './translate.ts';

/**
 * OTLP metrics → METRIC envelopes of kind `otel` (ADR 0046): one envelope per metric of a resource, at most
 * POINTS_PER_EVENT data points each. Gauges, sums and histograms are kept; exponential histograms become explicit
 * ones; summaries are refused (partial success).
 */
type Json = Record<string, unknown>;
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

export const POINTS_PER_EVENT = 1000;
const MAX_ATTRS = 32;
const MAX_BOUNDS = 200;
/** OTLP DataPointFlags.FLAG_NO_RECORDED_VALUE */
const NO_RECORDED_VALUE = 1;
const TEMPORALITY: Record<number, 'delta' | 'cumulative'> = { 1: 'delta', 2: 'cumulative' };

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Point attributes as strings (arrays and maps as JSON), at most 32, sorted by key so the series key is stable. */
function pointAttrs(kvs: unknown): Record<string, string> {
  const a = attrs(kvs);
  const out: Record<string, string> = {};
  for (const k of Object.keys(a).sort().slice(0, MAX_ATTRS)) {
    const v = a[k];
    if (v === undefined || v === null) continue;
    out[cut(k, 128)] = cut(typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v), 256);
  }
  return out;
}

/**
 * Exponential histogram → explicit bounds: bucket i of the positive range covers (base^(offset+i), base^(offset+i+1)],
 * base = 2^(2^-scale). The zero bucket and negative values go into the first bucket. Halves the resolution (merges
 * neighbours) until it fits in MAX_BOUNDS.
 */
export function exponentialToExplicit(p: Json): { bounds: number[]; buckets: number[] } | null {
  const scale = num(p.scale) ?? 0;
  const pos = (p.positive ?? {}) as Json;
  let offset = num(pos.offset) ?? 0;
  let counts = arr<unknown>(pos.bucketCounts).map((c) => num(c) ?? 0);
  const below = (num(p.zeroCount) ?? 0) + arr<unknown>((p.negative as Json | undefined)?.bucketCounts).reduce<number>((n, c) => n + (num(c) ?? 0), 0);
  let sc = scale;
  while (counts.length + 1 > MAX_BOUNDS) {
    // Index i at scale s is index floor(i/2) at scale s-1.
    const merged: number[] = [];
    const start = Math.floor(offset / 2);
    counts.forEach((c, i) => {
      const j = Math.floor((offset + i) / 2) - start;
      merged[j] = (merged[j] ?? 0) + c;
    });
    counts = Array.from(merged, (c) => c ?? 0);
    offset = start;
    sc -= 1;
  }
  const base = 2 ** (2 ** -sc);
  if (!Number.isFinite(base) || base <= 1) return null;
  const bounds = Array.from({ length: counts.length + 1 }, (_, i) => base ** (offset + i));
  if (bounds.some((b) => !Number.isFinite(b))) return null;
  // First bucket: (-inf, base^offset] holds the zero bucket and negatives; last: above the last bound (empty).
  return { bounds, buckets: [below, ...counts, 0] };
}

export function translateMetrics(req: Json, now = Date.now()): Translated {
  const events: Json[] = [];
  const weights: number[] = [];
  let dropped = 0;
  const reasons = new Set<string>();
  const drop = (n: number, reason: string) => {
    dropped += n;
    if (n) reasons.add(reason);
  };
  const oldest = now - LIMITS.maxEventAgeMs;
  const newest = now + LIMITS.maxClockSkewMs;

  for (const rm of arr<Json>(req.resourceMetrics)) {
    const res = resourceFields(rm.resource);
    for (const sm of arr<Json>(rm.scopeMetrics)) {
      for (const m of arr<Json>(sm.metrics)) {
        const name = typeof m.name === 'string' ? cut(m.name.trim(), 255) : '';
        const unit = typeof m.unit === 'string' ? cut(m.unit, 64) : '';
        let type: 'gauge' | 'sum' | 'histogram';
        let body: Json;
        if (m.gauge) [type, body] = ['gauge', m.gauge as Json];
        else if (m.sum) [type, body] = ['sum', m.sum as Json];
        else if (m.histogram) [type, body] = ['histogram', m.histogram as Json];
        else if (m.exponentialHistogram) [type, body] = ['histogram', m.exponentialHistogram as Json];
        else {
          drop(arr(((m.summary ?? {}) as Json).dataPoints).length || 1, m.summary ? 'summary metrics are not supported' : 'metric without data');
          continue;
        }
        const raw = arr<Json>(body.dataPoints);
        if (!name) {
          drop(raw.length, 'metric without a name');
          continue;
        }
        const temporality = type === 'gauge' ? undefined : TEMPORALITY[num(body.aggregationTemporality) ?? 0];
        if (type !== 'gauge' && !temporality) {
          drop(raw.length, 'unspecified aggregation temporality');
          continue;
        }
        const points: Json[] = [];
        for (const p of raw) {
          const t = nanosToMs(p.timeUnixNano);
          if (t === null || (num(p.flags) ?? 0) & NO_RECORDED_VALUE) {
            drop(1, 'data point without a time or value');
            continue;
          }
          if (t < oldest || t > newest) {
            drop(1, 'data point time outside the accepted window (7 days back, 5 minutes ahead)');
            continue;
          }
          const start = nanosToMs(p.startTimeUnixNano);
          const base = clean({ t, start: start ?? undefined, attrs: pointAttrs(p.attributes) });
          if (type !== 'histogram') {
            const value = num(p.asDouble) ?? num(p.asInt);
            if (value === undefined) {
              drop(1, 'data point without a time or value');
              continue;
            }
            points.push({ ...base, value });
            continue;
          }
          const hist = m.exponentialHistogram ? exponentialToExplicit(p) : { bounds: arr<unknown>(p.explicitBounds).map(num), buckets: arr<unknown>(p.bucketCounts).map(num) };
          const ok =
            hist &&
            hist.bounds.every((b) => b !== undefined) &&
            hist.buckets.every((c) => c !== undefined && c >= 0) &&
            hist.bounds.length <= MAX_BOUNDS &&
            (hist.buckets.length === 0 || hist.buckets.length === hist.bounds.length + 1);
          const count = num(p.count);
          if (!ok || count === undefined || count < 0) {
            drop(1, 'malformed histogram data point');
            continue;
          }
          points.push(
            clean({
              ...base,
              count,
              sum: num(p.sum),
              min: num(p.min),
              max: num(p.max),
              bounds: hist.buckets.length ? hist.bounds : undefined,
              buckets: hist.buckets.length ? hist.buckets : undefined,
            }),
          );
        }
        for (let i = 0; i < points.length; i += POINTS_PER_EVENT) {
          const chunk = points.slice(i, i + POINTS_PER_EVENT);
          const data = clean({ kind: 'otel', name, unit, type, temporality, monotonic: type === 'sum' ? Boolean(body.isMonotonic) : undefined, points: chunk });
          events.push(
            clean({
              event_type: 'METRIC',
              // Derived from the content: a retried export is deduplicated.
              event_id: stableId('metric', res, data),
              timestamp: new Date(Math.max(...chunk.map((p) => p.t as number))).toISOString(),
              ...res,
              data,
            }),
          );
          weights.push(chunk.length);
        }
      }
    }
  }
  return { events, weights, dropped, dropReason: reasons.size ? [...reasons].slice(0, 3).join('; ') : undefined };
}
