/** In-process token bucket keyed by an id. Bounded: least recently created entries are evicted. */
export class TokenBuckets {
  readonly #buckets = new Map<string, { tokens: number; last: number }>();
  readonly #maxEntries: number;
  constructor(maxEntries = 100_000) {
    this.#maxEntries = maxEntries;
  }
  /**
   * Try to take `cost` tokens from bucket `id` refilling at `ratePerSec` with capacity `burst`.
   * Returns 0 when allowed, otherwise the seconds to wait before retrying.
   */
  take(id: string, cost: number, ratePerSec: number, burst = ratePerSec * 2, now = Date.now()): number {
    let b = this.#buckets.get(id);
    if (!b) {
      if (this.#buckets.size >= this.#maxEntries) {
        const first = this.#buckets.keys().next().value;
        if (first !== undefined) this.#buckets.delete(first);
      }
      b = { tokens: burst, last: now };
      this.#buckets.set(id, b);
    }
    b.tokens = Math.min(burst, b.tokens + ((now - b.last) / 1000) * ratePerSec);
    b.last = now;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return 0;
    }
    return Math.max(1, Math.ceil((cost - b.tokens) / ratePerSec));
  }
}
