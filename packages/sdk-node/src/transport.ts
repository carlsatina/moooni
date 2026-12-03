import { gzipSync } from 'node:zlib';
import type { OutgoingEvent } from './types.ts';

const MAX_PER_REQUEST = 500;

export interface TransportOptions {
  apiKey: string;
  maxBatchSize: number;
  maxQueueSize: number;
  flushInterval: number;
  debug: boolean;
}

/** Batching HTTP transport: gzip, bounded queue, exponential backoff with jitter, Retry-After. Never throws. */
export class Transport {
  #queue: OutgoingEvent[] = [];
  #timer: NodeJS.Timeout | null = null;
  #inflight: Promise<void> | null = null;
  #retryAt = 0;
  #failures = 0;
  #disabled = false;
  readonly #url: string;
  readonly #o: TransportOptions;
  readonly #fetch: typeof fetch;
  dropped = 0;

  constructor(endpoint: string, o: TransportOptions) {
    this.#url = `${endpoint.replace(/\/+$/, '')}/api/v1/ingest/events`;
    this.#o = o;
    this.#fetch = globalThis.fetch.bind(globalThis); // captured before any instrumentation
  }

  get size(): number {
    return this.#queue.length;
  }

  push(e: OutgoingEvent): void {
    if (this.#disabled) return;
    this.#queue.push(e);
    if (this.#queue.length > this.#o.maxQueueSize) {
      this.#queue.splice(0, this.#queue.length - this.#o.maxQueueSize);
      this.dropped++;
    }
    if (this.#queue.length >= this.#o.maxBatchSize) this.#schedule(0);
    else this.#schedule(this.#o.flushInterval);
  }

  #schedule(ms: number): void {
    if (this.#timer && ms > 0) return;
    if (this.#timer) clearTimeout(this.#timer);
    const wait = Math.max(ms, this.#retryAt - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, wait);
    this.#timer.unref();
  }

  /** Sends everything queued (in chunks); resolves when done or when the server asked us to back off. */
  async flush(): Promise<void> {
    if (this.#inflight) await this.#inflight;
    while (this.#queue.length && !this.#disabled && Date.now() >= this.#retryAt) {
      const batch = this.#queue.splice(0, MAX_PER_REQUEST);
      this.#inflight = this.#send(batch);
      await this.#inflight;
      this.#inflight = null;
    }
    if (this.#queue.length && !this.#disabled) this.#schedule(Math.max(0, this.#retryAt - Date.now()));
  }

  async #send(batch: OutgoingEvent[]): Promise<void> {
    try {
      const res = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: `Bearer ${this.#o.apiKey}` },
        body: gzipSync(JSON.stringify({ sdk: { name: 'moooni-node', version: '0.1.0' }, events: batch })),
      });
      if (res.status === 401 || res.status === 403) {
        this.#disabled = true;
        this.#queue = [];
        if (this.#o.debug) console.warn('[moooni] ingestion key rejected; telemetry disabled');
        return;
      }
      if (res.status === 429 || res.status >= 500) return this.#backoff(batch, res.headers.get('retry-after'));
      // 202 with per-event retryable rejections (queue full): requeue only those.
      if (res.status === 202) {
        const body = (await res.json().catch(() => null)) as { rejected?: { index: number; retryable?: boolean }[] } | null;
        const retry = (body?.rejected ?? []).filter((r) => r.retryable).map((r) => batch[r.index]!).filter(Boolean);
        if (retry.length) return this.#backoff(retry, res.headers.get('retry-after'));
      }
      this.#failures = 0;
    } catch {
      this.#backoff(batch, null);
    }
  }

  #backoff(batch: OutgoingEvent[], retryAfter: string | null): void {
    this.#failures++;
    const base = Math.min(60_000, 1000 * 2 ** Math.min(this.#failures, 6));
    const server = retryAfter ? Number(retryAfter) * 1000 : 0;
    this.#retryAt = Date.now() + Math.max(server, Math.random() * base);
    this.#queue.unshift(...batch);
    if (this.#queue.length > this.#o.maxQueueSize) this.#queue.length = this.#o.maxQueueSize;
  }

  close(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
