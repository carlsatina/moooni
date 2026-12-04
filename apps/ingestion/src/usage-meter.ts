import type { Logger } from '@moooni/shared';
import type { UsageStore } from '@moooni/telemetry-storage';

/** Calendar day (UTC) and month start of a timestamp. */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const monthStart = (ms: number) => `${utcDay(ms).slice(0, 8)}01`;
/** Seconds until the next UTC month starts. */
export function secondsToNextMonth(ms: number): number {
  const d = new Date(ms);
  return Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - ms) / 1000);
}

/**
 * Usage metering for one ingestion process (ADR 0026): counts accepted events per organization, project, UTC day and
 * event type in memory and adds them to the usage store every few seconds. Month-to-date totals for quota checks are
 * read from the store at most every `cacheMs` per organization, plus what this process counted since.
 */
export class UsageMeter {
  readonly #store: UsageStore;
  readonly #logger: Logger;
  readonly #cacheMs: number;
  #pending = new Map<string, number>();
  readonly #mtd = new Map<string, { month: string; value: number; at: number; localSince: number }>();
  #timer: NodeJS.Timeout | null = null;

  constructor(store: UsageStore, logger: Logger, opts: { cacheMs?: number } = {}) {
    this.#store = store;
    this.#logger = logger;
    this.#cacheMs = opts.cacheMs ?? 15_000;
  }

  add(organizationId: string, projectId: string, eventType: string, n: number, now = Date.now()): void {
    if (n <= 0) return;
    const k = `${organizationId}|${projectId}|${utcDay(now)}|${eventType}`;
    this.#pending.set(k, (this.#pending.get(k) ?? 0) + n);
    const m = this.#mtd.get(organizationId);
    if (m && m.month === monthStart(now)) m.localSince += n;
  }

  /** Accepted events of the organization this calendar month (cached; at most `cacheMs` behind other replicas). */
  async monthToDate(organizationId: string, now = Date.now()): Promise<number> {
    const month = monthStart(now);
    const m = this.#mtd.get(organizationId);
    if (m && m.month === month && now - m.at < this.#cacheMs) return m.value + m.localSince;
    try {
      await this.flush(); // so the store includes what this process counted
      const value = (await this.#store.totals([organizationId], month, utcDay(now))).get(organizationId) ?? 0;
      this.#mtd.set(organizationId, { month, value, at: now, localSince: 0 });
      return value;
    } catch (err) {
      // Fail open: a usage-store outage must not stop ingestion. Use the last known value until the store answers.
      this.#logger.warn({ err }, 'usage lookup failed; using the last known month-to-date');
      return m && m.month === month ? m.value + m.localSince : 0;
    }
  }

  start(intervalMs = 5_000): void {
    this.#timer ??= setInterval(() => void this.flush().catch((err) => this.#logger.warn({ err }, 'usage flush failed')), intervalMs);
    this.#timer.unref();
  }

  async flush(): Promise<void> {
    if (this.#pending.size === 0) return;
    const batch = this.#pending;
    this.#pending = new Map();
    const rows = [...batch].map(([k, events]) => {
      const [organizationId, projectId, day, eventType] = k.split('|') as [string, string, string, string];
      return { organizationId, projectId, day, eventType, events };
    });
    try {
      await this.#store.increment(rows);
    } catch (err) {
      // Keep the counts for the next flush (bounded by the number of distinct keys).
      for (const [k, v] of batch) this.#pending.set(k, (this.#pending.get(k) ?? 0) + v);
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.flush().catch((err) => this.#logger.error({ err }, 'final usage flush failed; counts lost'));
  }
}
