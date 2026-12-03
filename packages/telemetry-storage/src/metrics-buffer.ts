import type { PlatformMetricsStore } from './types.ts';

const LATENCY_BUCKETS = [10, 50, 100, 250, 1000] as const;

/**
 * Accumulates internal counters in memory and flushes them periodically, so self-monitoring
 * costs one small upsert per interval instead of a write per request (no recursion into telemetry).
 */
export class MetricsBuffer {
  readonly #store: PlatformMetricsStore;
  #pending = new Map<string, number>();
  #timer: NodeJS.Timeout | null = null;
  constructor(store: PlatformMetricsStore) {
    this.#store = store;
  }
  inc(metric: string, by = 1): void {
    this.#pending.set(metric, (this.#pending.get(metric) ?? 0) + by);
  }
  /** Records a latency into coarse histogram buckets plus sum/count (for averages and approximate percentiles). */
  observe(prefix: string, ms: number): void {
    const le = LATENCY_BUCKETS.find((b) => ms <= b);
    this.inc(`${prefix}.le_${le ?? 'inf'}`);
    this.inc(`${prefix}.sum`, ms);
    this.inc(`${prefix}.count`);
  }
  start(intervalMs = 10_000): void {
    this.#timer ??= setInterval(() => void this.flush().catch(() => {}), intervalMs);
    this.#timer.unref();
  }
  async flush(): Promise<void> {
    if (this.#pending.size === 0) return;
    const snapshot = Object.fromEntries(this.#pending);
    this.#pending = new Map();
    try {
      await this.#store.increment(snapshot);
    } catch (err) {
      // Put counts back so a transient DB error does not lose them (bounded: only these keys).
      for (const [k, v] of Object.entries(snapshot)) this.inc(k, v);
      throw err;
    }
  }
  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.flush().catch(() => {});
  }
}

export const LATENCY_BUCKET_BOUNDS = LATENCY_BUCKETS;
