/**
 * Application metrics (ADR 0053): counters, histograms and gauges aggregated in memory and sent every `intervalMs` as
 * METRIC events of kind `otel`, the shape the OTLP receiver produces (ADR 0046), so they show on the Metrics page next
 * to OpenTelemetry metrics. Counters and histograms are delta (each export covers the time since the previous one);
 * gauges report their last value every interval. Timers are unref'd, so they never keep the process alive.
 */

export type MetricAttributes = Record<string, string | number | boolean | null | undefined>;

export interface MetricOptions {
  /** UCUM-style unit, e.g. `ms`, `By`, `{sale}`. Default ''. */
  unit?: string;
}

export interface HistogramOptions extends MetricOptions {
  /** Upper bounds of the buckets, ascending (at most 200). Default: the OpenTelemetry bounds, 0 … 10 000. */
  boundaries?: number[];
}

export interface Counter {
  /** Adds `value` (default 1, must be ≥ 0) to the series named by `attributes`. */
  add(value?: number, attributes?: MetricAttributes): void;
}
export interface Histogram {
  /** Records one measurement, e.g. a duration in ms or an amount. */
  record(value: number, attributes?: MetricAttributes): void;
}
export interface Gauge {
  /** Sets the current level of the series named by `attributes`; it is reported every interval until changed. */
  set(value: number, attributes?: MetricAttributes): void;
}

export const DEFAULT_BOUNDARIES = [0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000];
/** Distinct attribute sets kept per metric per interval; more are dropped (a cardinality guard). */
export const MAX_SERIES = 1000;
/** Distinct metric names per process. */
export const MAX_METRICS = 500;
const MAX_ATTRS = 32;
const MAX_BOUNDS = 200;

type Kind = 'counter' | 'histogram' | 'gauge';

interface Series {
  attrs: Record<string, string>;
  value: number;
  count: number;
  sum: number;
  min: number;
  max: number;
  buckets: number[];
}

interface Metric {
  name: string;
  unit: string;
  kind: Kind;
  bounds: number[];
  series: Map<string, Series>;
}

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** Attributes as strings, sorted by key (the series key is stable), at most 32; null and undefined values left out. */
export function normalizeAttributes(a: MetricAttributes | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!a) return out;
  let n = 0;
  for (const k of Object.keys(a).sort()) {
    const v = a[k];
    if (v === undefined || v === null) continue;
    out[cut(k, 128)] = cut(String(v), 256);
    if (++n >= MAX_ATTRS) break;
  }
  return out;
}

function validBounds(b: number[] | undefined): number[] {
  if (!b) return DEFAULT_BOUNDARIES;
  const sorted = [...new Set(b.filter((x) => Number.isFinite(x)))].sort((x, y) => x - y);
  return sorted.length && sorted.length <= MAX_BOUNDS ? sorted : DEFAULT_BOUNDARIES;
}

/** Bucket i holds values in (bounds[i-1], bounds[i]]; the last bucket holds values above the last bound. */
function bucketIndex(bounds: number[], v: number): number {
  let lo = 0;
  let hi = bounds.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (v <= bounds[mid]!) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export class MetricsAggregator {
  readonly #emit: (data: Record<string, unknown>) => void;
  readonly #intervalMs: number;
  readonly #warn: (msg: string) => void;
  readonly #metrics = new Map<string, Metric>();
  readonly #warned = new Set<string>();
  #start = Date.now();
  #timer: NodeJS.Timeout | undefined;
  #dirty = false;

  constructor(emit: (data: Record<string, unknown>) => void, intervalMs: number, warn: (msg: string) => void = () => {}) {
    this.#emit = emit;
    this.#intervalMs = Math.max(1000, intervalMs);
    this.#warn = warn;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.collect(), this.#intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  add(name: string, opts: MetricOptions | undefined, value: number, attributes?: MetricAttributes): void {
    if (!Number.isFinite(value) || value < 0) return this.#warnOnce(`counter ${name}: value must be a finite number ≥ 0`);
    const s = this.#series(name, 'counter', opts, attributes);
    if (!s) return;
    s.value += value;
    this.#dirty = true;
  }

  record(name: string, opts: HistogramOptions | undefined, value: number, attributes?: MetricAttributes): void {
    if (!Number.isFinite(value)) return this.#warnOnce(`histogram ${name}: value must be a finite number`);
    const m = this.#metric(name, 'histogram', opts);
    const s = m && this.#seriesOf(m, attributes);
    if (!m || !s) return;
    s.count++;
    s.sum += value;
    s.min = Math.min(s.min, value);
    s.max = Math.max(s.max, value);
    s.buckets[bucketIndex(m.bounds, value)]!++;
    this.#dirty = true;
  }

  set(name: string, opts: MetricOptions | undefined, value: number, attributes?: MetricAttributes): void {
    if (!Number.isFinite(value)) return this.#warnOnce(`gauge ${name}: value must be a finite number`);
    const s = this.#series(name, 'gauge', opts, attributes);
    if (!s) return;
    s.value = value;
    this.#dirty = true;
  }

  /**
   * Emits one event per metric covering the time since the previous collection, then starts a
   * new interval. Counters and histograms without measurements are left out; gauges keep reporting their last value.
   */
  collect(now = Date.now()): Record<string, unknown>[] {
    this.#dirty = false;
    const start = Math.min(this.#start, now);
    this.#start = now;
    const out: Record<string, unknown>[] = [];
    for (const m of this.#metrics.values()) {
      const points: Record<string, unknown>[] = [];
      for (const s of m.series.values()) {
        if (m.kind === 'gauge') points.push({ t: now, attrs: s.attrs, value: s.value });
        else if (m.kind === 'counter') points.push({ t: now, start, attrs: s.attrs, value: s.value });
        else points.push({ t: now, start, attrs: s.attrs, count: s.count, sum: s.sum, min: s.min, max: s.max, bounds: m.bounds, buckets: s.buckets });
      }
      if (m.kind !== 'gauge') m.series.clear();
      if (!points.length) continue;
      // MAX_SERIES (1000) points fit in one event, the server's limit per METRIC event.
      const data: Record<string, unknown> =
        m.kind === 'gauge'
          ? { kind: 'otel', name: m.name, unit: m.unit, type: 'gauge', points }
          : {
              kind: 'otel',
              name: m.name,
              unit: m.unit,
              type: m.kind === 'counter' ? 'sum' : 'histogram',
              temporality: 'delta',
              ...(m.kind === 'counter' ? { monotonic: true } : {}),
              points,
            };
      out.push(data);
      try {
        this.#emit(data);
      } catch {
        /* a failing emit must not stop the other metrics */
      }
    }
    return out;
  }

  /** Collects only when something was recorded since the previous export (for flush and beforeExit). */
  collectPending(now = Date.now()): Record<string, unknown>[] {
    return this.#dirty ? this.collect(now) : [];
  }

  #metric(name: string, kind: Kind, opts: HistogramOptions | undefined): Metric | null {
    const key = typeof name === 'string' ? cut(name.trim(), 255) : '';
    if (!key) {
      this.#warnOnce('metric without a name');
      return null;
    }
    const existing = this.#metrics.get(key);
    if (existing) {
      if (existing.kind === kind) return existing;
      this.#warnOnce(`metric ${key} is already a ${existing.kind}; ${kind} measurements are ignored`);
      return null;
    }
    if (this.#metrics.size >= MAX_METRICS) {
      this.#warnOnce(`more than ${MAX_METRICS} metric names; ${key} is ignored`);
      return null;
    }
    const m: Metric = { name: key, unit: cut(opts?.unit ?? '', 64), kind, bounds: kind === 'histogram' ? validBounds(opts?.boundaries) : [], series: new Map() };
    this.#metrics.set(key, m);
    return m;
  }

  #seriesOf(m: Metric, attributes: MetricAttributes | undefined): Series | null {
    const attrs = normalizeAttributes(attributes);
    const key = JSON.stringify(attrs);
    let s = m.series.get(key);
    if (s) return s;
    if (m.series.size >= MAX_SERIES) {
      this.#warnOnce(`metric ${m.name} has more than ${MAX_SERIES} attribute combinations; new ones are dropped (keep ids out of attributes)`);
      return null;
    }
    s = { attrs, value: 0, count: 0, sum: 0, min: Infinity, max: -Infinity, buckets: m.kind === 'histogram' ? new Array<number>(m.bounds.length + 1).fill(0) : [] };
    m.series.set(key, s);
    return s;
  }

  #series(name: string, kind: Kind, opts: MetricOptions | undefined, attributes: MetricAttributes | undefined): Series | null {
    const m = this.#metric(name, kind, opts);
    return m && this.#seriesOf(m, attributes);
  }

  #warnOnce(msg: string): void {
    if (this.#warned.has(msg)) return;
    this.#warned.add(msg);
    this.#warn(msg);
  }
}
