import type { Logger, SecretBox } from '@moooni/shared';
import type { PrismaClient, UptimeMonitor } from '@moooni/database';
import type { UptimeStore } from '@moooni/telemetry-storage';
import { runCheck, splitSecrets, type CheckConfig, type CheckResult, type MonitorSecrets, type SsrfGuard } from '@moooni/uptime';
import { nextState } from './state.ts';

export interface StatusChange {
  monitor: UptimeMonitor;
  status: 'up' | 'down';
  result: CheckResult;
  at: Date;
}

export interface UptimeSchedulerOptions {
  /** Checks running at once in this process. */
  concurrency: number;
  /** Checks running at once per organization in this process. */
  perOrgConcurrency: number;
  tickMs?: number;
  /** Called after a confirmed status change has been stored (alert engine). */
  onStatusChange?: (c: StatusChange) => Promise<void>;
  /** Decrypts monitors' request headers and bodies (`secrets_enc`); null without MOOONI_ENCRYPTION_KEY. */
  box?: SecretBox | null;
}

/**
 * Runs due uptime monitors. Monitors are claimed with FOR UPDATE SKIP LOCKED and rescheduled in the same statement,
 * so several workers share the load without running a monitor twice. A monitor that is failing (pending) or down is
 * checked every retry interval; the next run is never sooner than its timeout, so runs of one monitor cannot overlap.
 */
export class UptimeScheduler {
  readonly #prisma: PrismaClient;
  readonly #store: UptimeStore;
  readonly #guard: SsrfGuard;
  readonly #logger: Logger;
  readonly #opts: Required<Omit<UptimeSchedulerOptions, 'onStatusChange' | 'box'>> & Pick<UptimeSchedulerOptions, 'onStatusChange' | 'box'>;
  readonly #running = new Map<string, number>(); // org → running checks
  readonly #inflight = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | null = null;
  #ticking = false;

  constructor(prisma: PrismaClient, store: UptimeStore, guard: SsrfGuard, logger: Logger, opts: UptimeSchedulerOptions) {
    this.#prisma = prisma;
    this.#store = store;
    this.#guard = guard;
    this.#logger = logger;
    this.#opts = { tickMs: 1000, ...opts };
  }

  get running(): number {
    return this.#inflight.size;
  }

  start(): void {
    this.#timer ??= setInterval(() => void this.tick().catch((err) => this.#logger.error({ err }, 'uptime tick failed')), this.#opts.tickMs);
  }

  /** Resolves when the checks started so far have been recorded. */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.#inflight]);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await Promise.allSettled([...this.#inflight]);
  }

  /** Claims due monitors (up to the free slots) and starts their checks. Returns how many were started. */
  async tick(): Promise<number> {
    if (this.#ticking) return 0;
    this.#ticking = true;
    try {
      const free = this.#opts.concurrency - this.#inflight.size;
      if (free <= 0) return 0;
      const due = await this.#prisma.$queryRawUnsafe<{ id: string }[]>(
        `UPDATE uptime_monitors m
         SET next_run_at = now() + make_interval(secs => GREATEST(
               CASE WHEN m.status IN ('down', 'pending') THEN m.retry_interval_sec ELSE m.interval_sec END,
               ceil(m.timeout_ms / 1000.0) + 1))
         FROM (SELECT id FROM uptime_monitors WHERE enabled AND next_run_at <= now() ORDER BY next_run_at LIMIT $1 FOR UPDATE SKIP LOCKED) d
         WHERE m.id = d.id RETURNING m.id`,
        free,
      );
      if (!due.length) return 0;
      const monitors = await this.#prisma.uptimeMonitor.findMany({ where: { id: { in: due.map((d) => d.id) } } });
      let started = 0;
      for (const m of monitors) {
        const busy = this.#running.get(m.organizationId) ?? 0;
        if (busy >= this.#opts.perOrgConcurrency) {
          // Organization at its limit: retry shortly instead of waiting a whole interval.
          await this.#prisma.uptimeMonitor.update({ where: { id: m.id }, data: { nextRunAt: new Date(Date.now() + 1000) } });
          continue;
        }
        this.#running.set(m.organizationId, busy + 1);
        const p: Promise<void> = this.run(m)
          .then(() => undefined)
          .catch((err) => this.#logger.error({ err, monitorId: m.id }, 'uptime check failed to record'))
          .finally(() => {
            this.#running.set(m.organizationId, (this.#running.get(m.organizationId) ?? 1) - 1);
            this.#inflight.delete(p);
          });
        this.#inflight.add(p);
        started++;
      }
      return started;
    } finally {
      this.#ticking = false;
    }
  }

  /** The full check: stored config plus the decrypted request headers and body (or ones from before encryption). */
  #checkConfig(m: UptimeMonitor): CheckConfig {
    const { config, secrets: legacy } = splitSecrets(m.config as Record<string, unknown>);
    let secrets: MonitorSecrets = legacy;
    if (m.secretsEnc) {
      if (!this.#opts.box) throw new Error('MOOONI_ENCRYPTION_KEY is not set, so this monitor\'s request headers cannot be read');
      secrets = { ...legacy, ...(JSON.parse(this.#opts.box.decrypt(m.secretsEnc)) as MonitorSecrets) };
    }
    return { ...config, ...secrets, kind: m.kind } as CheckConfig;
  }

  /** Runs one check and records it: result row, monitor state, status history, status-change hook. */
  async run(m: UptimeMonitor): Promise<CheckResult> {
    const at = new Date();
    let result: CheckResult;
    try {
      result = await runCheck(this.#guard, this.#checkConfig(m), m.timeoutMs);
    } catch (err) {
      result = { ok: false, latencyMs: 0, error: (err as Error).message };
    }
    const scope = { organizationId: m.organizationId, projectId: m.projectId };
    await this.#store.insert([{ ...scope, monitorId: m.id, ts: at, ok: result.ok, statusCode: result.statusCode ?? null, latencyMs: result.latencyMs, error: result.error ?? null }]);
    // Re-read the counters: the monitor may have been edited, paused or deleted while the check ran.
    const cur = await this.#prisma.uptimeMonitor.findUnique({ where: { id: m.id } });
    if (!cur || !cur.enabled) return result;
    const next = nextState(cur, result.ok);
    const updated = await this.#prisma.uptimeMonitor.update({
      where: { id: m.id },
      data: {
        status: next.status,
        consecutiveFailures: next.consecutiveFailures,
        consecutiveOk: next.consecutiveOk,
        lastCheckedAt: at,
        lastLatencyMs: result.latencyMs,
        lastStatusCode: result.statusCode ?? null,
        lastError: result.error ?? null,
        ...(result.certExpiresAt ? { certExpiresAt: new Date(result.certExpiresAt) } : {}),
        ...(next.status !== cur.status ? { statusSince: at } : {}),
        // Failing: check again after the (shorter) retry interval to confirm the outage quickly.
        ...(next.status === 'pending' || (next.status === 'down' && cur.status !== 'down')
          ? { nextRunAt: new Date(at.getTime() + Math.max(cur.retryIntervalSec * 1000, cur.timeoutMs + 1000)) }
          : {}),
      },
    });
    if (next.changed) {
      await this.#store.recordStatus(scope, m.id, at, next.changed, next.changed === 'down' ? (result.error ?? null) : null);
      // Alert on outages and on recovery from them; the first "up" of a new or resumed monitor is not news.
      if (next.changed === 'down' || cur.status === 'down') await this.#opts.onStatusChange?.({ monitor: updated, status: next.changed, result, at });
    }
    return result;
  }
}
