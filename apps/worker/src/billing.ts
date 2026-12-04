import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@moooni/database';
import type { UsageStore } from '@moooni/telemetry-storage';
import { monthRange, previousMonth, summarizeUsage, type Logger } from '@moooni/shared';
import { sign } from '@moooni/notifications';
import type { Exclusive } from './maintenance.ts';

const HOUR = 3_600_000;
/** A month is reported this long after it ends (ingestion flushes usage counts every 5 s). */
const CLOSE_DELAY_MS = HOUR;
const MAX_ATTEMPTS = 20;
const BATCH = 50;

export interface BillingOptions {
  webhookUrl: string;
  webhookSecret: string;
  now?: () => Date;
  /** Test hook: replaces fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Retry delay after `attempts` failures: 1, 2, 4 … minutes, at most 6 hours (20 attempts span about 4 days). */
export const backoffMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 6 * HOUR);

/**
 * Optional billing hook (ADR 0032): once a UTC month has closed, one `usage.monthly` report per organization is frozen
 * in `billing_reports` and POSTed (signed) to the configured URL, retried with backoff until the receiver answers 2xx.
 */
export class BillingJob {
  readonly #prisma: PrismaClient;
  readonly #usage: UsageStore;
  readonly #logger: Logger;
  readonly #o: Required<Omit<BillingOptions, 'fetch'>> & { fetch: typeof fetch };
  #timer: NodeJS.Timeout | null = null;

  constructor(prisma: PrismaClient, usage: UsageStore, logger: Logger, opts: BillingOptions) {
    this.#prisma = prisma;
    this.#usage = usage;
    this.#logger = logger;
    this.#o = { now: () => new Date(), timeoutMs: 10_000, fetch: globalThis.fetch, ...opts };
  }

  /** Freezes the reports of the last closed month for organizations that existed during it (idempotent). */
  async close(): Promise<number> {
    const now = this.#o.now();
    const period = previousMonth(new Date(now.getTime() - CLOSE_DELAY_MS));
    const range = monthRange(period)!;
    const periodEnd = new Date(`${range.to}T23:59:59.999Z`);
    const orgs = await this.#prisma.organization.findMany({
      where: { createdAt: { lte: periodEnd }, billingReports: { none: { period } } },
      select: { id: true, name: true, slug: true, monthlyEventQuota: true },
      take: 500,
    });
    for (const org of orgs) {
      const rows = await this.#usage.daily(org.id, range.from, range.to);
      const projects = await this.#prisma.project.findMany({ where: { organizationId: org.id }, select: { id: true, name: true } });
      const names = new Map(projects.map((p) => [p.id, p.name]));
      const summary = summarizeUsage(rows);
      const id = randomUUID();
      const payload = {
        id,
        type: 'usage.monthly',
        version: 1,
        createdAt: now.toISOString(),
        period: { month: period, from: range.from, to: range.to },
        organization: { id: org.id, name: org.name, slug: org.slug, monthlyEventQuota: org.monthlyEventQuota === null ? null : Number(org.monthlyEventQuota) },
        usage: {
          events: summary.events,
          byEventType: summary.byEventType,
          // Deleted projects keep counting toward the month; their name is null.
          projects: summary.projects.map((p) => ({ ...p, name: names.get(p.projectId) ?? null })),
        },
      };
      await this.#prisma.billingReport.createMany({
        data: [{ id, organizationId: org.id, period, payload: payload as unknown as Prisma.InputJsonValue, nextAttemptAt: now, createdAt: now }],
        skipDuplicates: true,
      });
    }
    if (orgs.length) this.#logger.info({ period, organizations: orgs.length }, 'billing reports created');
    return orgs.length;
  }

  /** Sends due reports; returns how many were delivered. */
  async deliver(): Promise<number> {
    const now = this.#o.now();
    const due = await this.#prisma.billingReport.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      take: BATCH,
    });
    let sent = 0;
    for (const r of due) {
      const body = JSON.stringify(r.payload);
      let error: string | null = null;
      try {
        const res = await this.#o.fetch(this.#o.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'Moooni-Billing/1', 'x-moooni-event': 'usage.monthly', 'x-moooni-delivery': r.id, 'x-moooni-signature': sign(this.#o.webhookSecret, body) },
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(this.#o.timeoutMs),
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}`;
      } catch (err) {
        error = (err as Error).name === 'TimeoutError' ? 'timed out' : `request failed: ${(err as Error).message}`.slice(0, 300);
      }
      const attempts = r.attempts + 1;
      if (!error) {
        await this.#prisma.billingReport.update({ where: { id: r.id }, data: { status: 'sent', attempts, sentAt: now, lastError: null } });
        sent++;
      } else {
        const failed = attempts >= MAX_ATTEMPTS;
        await this.#prisma.billingReport.update({
          where: { id: r.id },
          data: { attempts, lastError: error, status: failed ? 'failed' : 'pending', nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)) },
        });
        this.#logger.warn({ reportId: r.id, period: r.period, attempts, error, failed }, 'billing report delivery failed');
      }
    }
    return sent;
  }

  async runOnce(): Promise<void> {
    await this.close();
    await this.deliver();
  }

  /** Every minute, on one worker replica at a time. */
  start(exclusive: Exclusive, intervalMs = 60_000): void {
    const tick = () =>
      void exclusive('billing', () => this.runOnce()).catch((err) => this.#logger.error({ err }, 'billing job failed'));
    this.#timer ??= setInterval(tick, intervalMs);
    this.#timer.unref();
    tick();
  }
  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
