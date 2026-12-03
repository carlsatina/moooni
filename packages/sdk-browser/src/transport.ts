import type { OutgoingEvent } from './types';
import { storage } from './util';

export interface TransportOptions {
  endpoint: string;
  apiKey: string;
  maxBatchSize: number;
  maxQueueSize: number;
  flushInterval: number;
  debug: boolean;
}

const MAX_PER_REQUEST = 100;
const PERSIST_MAX = 100;

/**
 * Batching transport. Never throws and never blocks: sends with fetch(keepalive), switches to
 * sendBeacon when the page is hidden, backs off on 429/5xx/network errors (honouring Retry-After),
 * drops on permanent errors, and keeps a small bounded backlog in localStorage across reloads.
 */
export class Transport {
  readonly #o: TransportOptions;
  readonly #url: string;
  readonly #fetch: typeof fetch | undefined;
  readonly #persistKey: string;
  #queue: OutgoingEvent[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inFlight = false;
  #failures = 0;
  #notBefore = 0;
  #disabled = false;

  constructor(o: TransportOptions) {
    this.#o = o;
    this.#url = `${o.endpoint.replace(/\/+$/, '')}/api/v1/ingest/events`;
    // Capture the native fetch before any instrumentation can wrap it (no self-instrumentation).
    this.#fetch = typeof fetch === 'function' ? fetch.bind(globalThis) : undefined;
    this.#persistKey = `moooni:q:${o.apiKey.slice(-8)}`;
    this.#restore();
  }

  get url(): string {
    return this.#url;
  }
  get size(): number {
    return this.#queue.length;
  }

  push(e: OutgoingEvent): void {
    if (this.#disabled) return;
    this.#queue.push(e);
    if (this.#queue.length > this.#o.maxQueueSize) this.#queue.splice(0, this.#queue.length - this.#o.maxQueueSize);
    if (this.#queue.length >= this.#o.maxBatchSize) this.#schedule(0);
    else this.#schedule(this.#o.flushInterval);
  }

  #schedule(ms: number): void {
    const wait = Math.max(ms, this.#notBefore - Date.now());
    if (this.#timer && ms > 0) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, wait);
  }

  /** Start sending anything restored from a previous page load. */
  kick(): void {
    if (this.#queue.length) this.#schedule(0);
  }

  /** Send everything queued now. Resolves when the attempt is finished (never rejects). */
  async flush(): Promise<void> {
    if (this.#inFlight || this.#queue.length === 0 || !this.#fetch || this.#disabled) return;
    if (Date.now() < this.#notBefore) return this.#schedule(0);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    this.#inFlight = true;
    try {
      while (this.#queue.length) {
        const batch = this.#queue.splice(0, MAX_PER_REQUEST);
        const ok = await this.#send(batch);
        if (!ok) break;
      }
    } finally {
      this.#inFlight = false;
    }
    if (this.#queue.length) this.#schedule(this.#o.flushInterval);
  }

  async #send(batch: OutgoingEvent[]): Promise<boolean> {
    const body = JSON.stringify({ sdk: { name: 'moooni-browser', version: '0.1.0' }, events: batch });
    let res: Response;
    try {
      res = await this.#fetch!(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#o.apiKey}` },
        body,
        keepalive: body.length < 60_000,
        credentials: 'omit',
      });
    } catch (err) {
      this.#backoff(batch, null);
      this.#log('network error', err);
      return false;
    }
    if (res.status === 202) {
      this.#failures = 0;
      try {
        const r = (await res.json()) as { rejected?: { index: number; retryable?: boolean }[] };
        const retry = (r.rejected ?? []).filter((x) => x.retryable).map((x) => batch[x.index]!);
        if (retry.length) this.#backoff(retry, res.headers.get('retry-after'));
      } catch {
        /* body is optional for us */
      }
      return true;
    }
    if (res.status === 429 || res.status >= 500) {
      this.#backoff(batch, res.headers.get('retry-after'));
      return false;
    }
    // Permanent: bad key, origin not allowed, malformed or too large. Drop, and stop entirely on auth errors.
    if (res.status === 401 || res.status === 403) this.#disabled = true;
    this.#log(`dropped ${batch.length} events (HTTP ${res.status})`);
    return true;
  }

  #backoff(batch: OutgoingEvent[], retryAfter: string | null): void {
    this.#failures++;
    const base = Math.min(60_000, 1000 * 2 ** Math.min(this.#failures - 1, 6));
    const ra = retryAfter ? Number(retryAfter) * 1000 : 0;
    this.#notBefore = Date.now() + Math.max(ra, base / 2 + Math.random() * (base / 2));
    this.#queue.unshift(...batch);
    if (this.#queue.length > this.#o.maxQueueSize) this.#queue.length = this.#o.maxQueueSize;
  }

  /** Page is going away: hand everything to sendBeacon, persist what it refuses. */
  flushOnUnload(): void {
    if (!this.#queue.length || this.#disabled) return;
    const beacon = typeof navigator !== 'undefined' && navigator.sendBeacon?.bind(navigator);
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    while (this.#queue.length && beacon && !offline) {
      const batch = this.#queue.slice(0, MAX_PER_REQUEST);
      const body = JSON.stringify({ events: batch });
      // text/plain avoids a CORS preflight, which beacons cannot do.
      const ok = beacon(`${this.#url}?key=${encodeURIComponent(this.#o.apiKey)}`, new Blob([body], { type: 'text/plain' }));
      if (!ok) break;
      this.#queue.splice(0, batch.length);
    }
    this.#persist();
  }

  #persist(): void {
    const s = storage('local');
    if (!s) return;
    try {
      if (this.#queue.length) s.setItem(this.#persistKey, JSON.stringify(this.#queue.slice(-PERSIST_MAX)));
      else s.removeItem(this.#persistKey);
    } catch {
      /* quota exceeded: give up silently */
    }
  }

  #restore(): void {
    const s = storage('local');
    if (!s) return;
    try {
      const raw = s.getItem(this.#persistKey);
      s.removeItem(this.#persistKey);
      if (raw) {
        const saved = JSON.parse(raw) as OutgoingEvent[];
        if (Array.isArray(saved)) this.#queue.push(...saved.slice(-PERSIST_MAX));
      }
    } catch {
      /* corrupted entry */
    }
  }

  #log(...args: unknown[]): void {
    if (this.#o.debug) console.warn('[moooni]', ...args);
  }
}
