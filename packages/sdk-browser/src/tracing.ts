/**
 * Browser performance monitoring (ADR 0016): `pageload` and `navigation` transactions with Web Vitals, resource and
 * request spans, and W3C traceparent on requests to your own backends so their segments join the same trace.
 */
export interface SpanRecord {
  span_id: string;
  parent_span_id: string;
  op: string;
  description?: string;
  start_offset_ms: number;
  duration_ms: number;
  status?: string;
  data?: Record<string, string | number | boolean>;
}

export interface TracingOptions {
  sampleRate: number;
  /** URLs that receive traceparent (strings match as prefixes). Same-origin requests always do. */
  targets: (string | RegExp)[];
  /** Maps a path to a transaction name (e.g. "/orders/123" → "/orders/:id"). */
  routeName?: (path: string) => string;
  emit: (payload: Record<string, unknown>, ids: { timestamp: string; traceId: string; spanId: string }) => void;
  route: () => string;
  ingest: string;
}

const hex = (bytes: number) => {
  const b = new Uint8Array(bytes);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(b);
  else for (let i = 0; i < bytes; i++) b[i] = (Math.random() * 256) | 0;
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
};
const now = () => performance.now();
const r2 = (n: number) => Math.round(n * 100) / 100;
const MAX_SPANS = 1000;
const IDLE_MS = 1000;

interface Tx {
  traceId: string;
  spanId: string;
  op: 'pageload' | 'navigation';
  name: string;
  /** performance.now() of the start (0 = navigation start for page loads). */
  start: number;
  sampled: boolean;
  spans: SpanRecord[];
  pending: number;
  lastActivity: number;
  finished: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export class BrowserTracing {
  readonly #o: TracingOptions;
  #tx: Tx | null = null;
  #cleanup: (() => void)[] = [];
  readonly #vitals: { fcp?: number; lcp?: number; cls: number; inp?: number; ttfb?: number } = { cls: 0 };

  constructor(o: TracingOptions) {
    this.#o = o;
    if (typeof window === 'undefined' || typeof performance === 'undefined') return;
    this.#observeVitals();
    this.#startPageload();
    const hidden = () => document.visibilityState === 'hidden' && this.#finish();
    document.addEventListener('visibilitychange', hidden);
    this.#cleanup.push(() => document.removeEventListener('visibilitychange', hidden));
  }

  close(): void {
    this.#finish();
    for (const fn of this.#cleanup) fn();
    this.#cleanup = [];
  }

  /** Route change (SPA): ends the current transaction and starts a navigation. */
  navigation(path: string): void {
    this.#finish();
    this.#tx = this.#newTx('navigation', path, now());
    this.#scheduleIdle();
  }

  /**
   * Called by the fetch / XHR instrumentation before a request. Returns the traceparent to send (or null) and a
   * function that ends the request's span.
   */
  request(method: string, url: string): { traceparent: string | null; end: (status: number) => void } {
    const abs = this.#absolute(url);
    if (!abs || abs.startsWith(this.#o.ingest)) return { traceparent: null, end: () => undefined };
    const propagate = this.#propagates(abs);
    const tx = this.#tx && !this.#tx.finished ? this.#tx : null;
    if (!tx) {
      // Outside a page load / navigation: still connect the backend segment to a (new) trace.
      return { traceparent: propagate ? `00-${hex(16)}-${hex(8)}-${Math.random() < this.#o.sampleRate ? '01' : '00'}` : null, end: () => undefined };
    }
    const spanId = hex(8);
    const started = now();
    tx.pending++;
    tx.lastActivity = started;
    return {
      traceparent: propagate ? `00-${tx.traceId}-${spanId}-${tx.sampled ? '01' : '00'}` : null,
      end: (status: number) => {
        tx.pending = Math.max(0, tx.pending - 1);
        tx.lastActivity = now();
        if (tx.sampled && !tx.finished)
          this.#push(tx, {
            span_id: spanId,
            parent_span_id: tx.spanId,
            op: 'http.client',
            description: `${method} ${abs.split(/[?#]/)[0]}`,
            start_offset_ms: r2(Math.max(0, started - tx.start)),
            duration_ms: r2(now() - started),
            status: status === 0 || status >= 500 ? 'error' : 'ok',
            data: { 'http.status_code': status },
          });
        this.#scheduleIdle();
      },
    };
  }

  // ---------- internals ----------
  #newTx(op: Tx['op'], path: string, start: number): Tx {
    const p = path.split(/[?#]/)[0] || '/';
    return {
      traceId: hex(16),
      spanId: hex(8),
      op,
      name: (this.#o.routeName?.(p) ?? p).slice(0, 512),
      start,
      sampled: Math.random() < this.#o.sampleRate,
      spans: [],
      pending: 0,
      lastActivity: start,
      finished: false,
    };
  }

  #startPageload(): void {
    this.#tx = this.#newTx('pageload', this.#o.route(), 0);
    const afterLoad = () => setTimeout(() => this.#scheduleIdle(), 0);
    if (document.readyState === 'complete') afterLoad();
    else {
      window.addEventListener('load', afterLoad, { once: true });
      this.#cleanup.push(() => window.removeEventListener('load', afterLoad));
    }
    // Never longer than 30 s.
    const cap = setTimeout(() => this.#finish(), 30_000);
    this.#cleanup.push(() => clearTimeout(cap));
  }

  #scheduleIdle(): void {
    const tx = this.#tx;
    if (!tx || tx.finished) return;
    if (tx.timer) clearTimeout(tx.timer);
    if (tx.op === 'pageload' && document.readyState !== 'complete') return;
    tx.timer = setTimeout(() => {
      if (tx.pending === 0 && now() - tx.lastActivity >= IDLE_MS - 5) this.#finish(tx);
      else this.#scheduleIdle();
    }, IDLE_MS);
    if (tx.op === 'navigation' && now() - tx.start > 15_000) this.#finish(tx);
  }

  #push(tx: Tx, s: SpanRecord): void {
    if (tx.spans.length < MAX_SPANS) tx.spans.push(s);
  }

  #finish(only?: Tx): void {
    const tx = this.#tx;
    if (!tx || tx.finished || (only && only !== tx)) return;
    tx.finished = true;
    if (tx.timer) clearTimeout(tx.timer);
    if (!tx.sampled) return;
    const end = now();
    const measurements: Record<string, number> = {};
    if (tx.op === 'pageload') {
      this.#pageloadSpans(tx, end);
      for (const k of ['fcp', 'lcp', 'ttfb', 'inp'] as const) if (this.#vitals[k] !== undefined) measurements[k] = r2(this.#vitals[k]!);
      measurements.cls = Math.round(this.#vitals.cls * 10_000) / 10_000;
    } else if (this.#vitals.inp !== undefined) measurements.inp = r2(this.#vitals.inp);
    const timeOrigin = performance.timeOrigin ?? Date.now() - end;
    this.#o.emit(
      {
        name: tx.name,
        op: tx.op,
        duration_ms: r2(end - tx.start),
        status: 'ok',
        sample_rate: this.#o.sampleRate,
        ...(Object.keys(measurements).length ? { measurements } : {}),
        ...(tx.spans.length ? { spans: tx.spans.sort((a, b) => a.start_offset_ms - b.start_offset_ms) } : {}),
      },
      { timestamp: new Date(timeOrigin + tx.start).toISOString(), traceId: tx.traceId, spanId: tx.spanId },
    );
  }

  /** Navigation Timing phases and resources (excluding requests already recorded as http.client spans). */
  #pageloadSpans(tx: Tx, end: number): void {
    const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    const phase = (op: string, description: string, a: number, b: number) => {
      if (b > a && a >= 0) this.#push(tx, { span_id: hex(8), parent_span_id: tx.spanId, op, description, start_offset_ms: r2(a), duration_ms: r2(b - a) });
    };
    if (nav) {
      phase('browser.dns', 'DNS lookup', nav.domainLookupStart, nav.domainLookupEnd);
      phase('browser.connect', 'Connect', nav.connectStart, nav.connectEnd);
      phase('browser.request', 'Request', nav.requestStart, nav.responseStart);
      phase('browser.response', 'Response', nav.responseStart, nav.responseEnd);
      phase('browser.dom', 'DOM content loaded', nav.responseEnd, nav.domContentLoadedEventEnd);
      phase('browser.load', 'Load event', nav.domContentLoadedEventEnd, nav.loadEventEnd);
    }
    const resources = (performance.getEntriesByType?.('resource') ?? []) as PerformanceResourceTiming[];
    let n = 0;
    for (const r of resources) {
      if (r.startTime > end || n >= 100) break;
      if (r.initiatorType === 'fetch' || r.initiatorType === 'xmlhttprequest' || r.name.startsWith(this.#o.ingest)) continue;
      n++;
      this.#push(tx, {
        span_id: hex(8),
        parent_span_id: tx.spanId,
        op: `resource.${r.initiatorType || 'other'}`,
        description: r.name.split(/[?#]/)[0]!.slice(0, 2048),
        start_offset_ms: r2(r.startTime),
        duration_ms: r2(r.duration),
        ...(r.transferSize ? { data: { 'http.response_transfer_size': r.transferSize } } : {}),
      });
    }
  }

  #observeVitals(): void {
    const observe = (type: string, fn: (entries: PerformanceEntryList) => void, extra: Record<string, unknown> = {}) => {
      try {
        if (!PerformanceObserver.supportedEntryTypes?.includes(type)) return;
        const po = new PerformanceObserver((list) => fn(list.getEntries()));
        po.observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
        this.#cleanup.push(() => po.disconnect());
      } catch {
        /* unsupported */
      }
    };
    observe('paint', (es) => {
      for (const e of es) if (e.name === 'first-contentful-paint') this.#vitals.fcp = e.startTime;
    });
    observe('largest-contentful-paint', (es) => {
      const last = es[es.length - 1];
      if (last) this.#vitals.lcp = last.startTime;
    });
    observe('layout-shift', (es) => {
      for (const e of es as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) this.#vitals.cls += e.value;
    });
    // INP approximation: the slowest interaction seen so far.
    observe('event', (es) => {
      for (const e of es as (PerformanceEntry & { interactionId?: number })[]) if (e.interactionId) this.#vitals.inp = Math.max(this.#vitals.inp ?? 0, e.duration);
    }, { durationThreshold: 40 });
    const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav && nav.responseStart > 0) this.#vitals.ttfb = nav.responseStart;
  }

  #absolute(url: string): string | null {
    try {
      return new URL(url, location.href).href;
    } catch {
      return null;
    }
  }

  #propagates(abs: string): boolean {
    if (abs.startsWith(location.origin + '/')) return true;
    return this.#o.targets.some((t) => (typeof t === 'string' ? abs.startsWith(t) : t.test(abs)));
  }
}
