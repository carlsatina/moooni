import type { Logger, SecretBox } from '@moooni/shared';
import type { PrismaClient } from '@moooni/database';
import { DeliveryError, type ChannelConfig, type NotificationMessage, type NotificationSender } from '@moooni/notifications';
import type { AlertEngine } from './engine.ts';
import { evaluate, type EvalDeps } from './evaluators.ts';

export interface AlertRunnerOptions {
  /** Rule evaluation period (uptime rules are also evaluated right after a monitor changes status). */
  evaluateMs?: number;
  /** Delivery polling period. */
  deliverMs?: number;
  /** Per channel: deliveries per minute before the rest are deferred (storm protection). */
  channelPerMinute?: number;
  maxAttempts?: number;
}

/** Periodic rule evaluation, notification planning and channel delivery with retries (ADR 0015). */
export class AlertRunner {
  readonly #o: Required<AlertRunnerOptions>;
  #timers: NodeJS.Timeout[] = [];
  #busy = { evaluate: false, deliver: false };
  readonly #sentPerChannel = new Map<string, number[]>();

  readonly prisma: PrismaClient;
  readonly engine: AlertEngine;
  readonly deps: EvalDeps;
  readonly sender: NotificationSender;
  readonly box: SecretBox | null;
  readonly logger: Logger;

  constructor(prisma: PrismaClient, engine: AlertEngine, deps: EvalDeps, sender: NotificationSender, box: SecretBox | null, logger: Logger, opts: AlertRunnerOptions = {}) {
    this.prisma = prisma;
    this.engine = engine;
    this.deps = deps;
    this.sender = sender;
    this.box = box;
    this.logger = logger;
    this.#o = { evaluateMs: 30_000, deliverMs: 5_000, channelPerMinute: 20, maxAttempts: 6, ...opts };
  }

  start(): void {
    const loop = (fn: () => Promise<unknown>, ms: number, name: string) =>
      this.#timers.push(setInterval(() => void fn().catch((err) => this.logger.error({ err }, `${name} failed`)), ms).unref());
    loop(() => this.evaluateAll(), this.#o.evaluateMs, 'alert evaluation');
    loop(() => this.deliver(), this.#o.deliverMs, 'notification delivery');
  }

  stop(): void {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
  }

  /** Evaluates every enabled rule (optionally only some kinds / one project). */
  async evaluateAll(filter: { kinds?: string[]; projectId?: string } = {}): Promise<number> {
    if (this.#busy.evaluate && !filter.projectId) return 0;
    if (!filter.projectId) this.#busy.evaluate = true;
    try {
      const rules = await this.prisma.alertRule.findMany({
        where: { enabled: true, ...(filter.kinds ? { kind: { in: filter.kinds } } : {}), ...(filter.projectId ? { projectId: filter.projectId } : {}) },
      });
      for (const rule of rules) {
        try {
          const { targets, complete } = await evaluate(rule, this.deps);
          await this.engine.apply(rule, targets, complete);
        } catch (err) {
          this.logger.error({ err, ruleId: rule.id }, 'rule evaluation failed');
        }
      }
      // Resolve alerts of disabled or deleted rules.
      if (!filter.kinds && !filter.projectId) {
        const stale = await this.prisma.alertState.findMany({ where: { status: 'firing', rule: { enabled: false } }, include: { rule: true }, take: 500 });
        for (const st of stale) await this.engine.resolve(st.rule, st);
        await this.engine.planNotifications();
      }
      return rules.length;
    } finally {
      if (!filter.projectId) this.#busy.evaluate = false;
    }
  }

  /** Sends due deliveries. Returns the number attempted. */
  async deliver(): Promise<number> {
    if (this.#busy.deliver) return 0;
    this.#busy.deliver = true;
    try {
      const claimed = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `UPDATE public.notification_deliveries d SET status = 'sending', attempts = d.attempts + 1, next_attempt_at = now() + interval '2 minutes'
         FROM (SELECT id FROM public.notification_deliveries WHERE status IN ('pending', 'sending') AND next_attempt_at <= now()
               ORDER BY next_attempt_at LIMIT 50 FOR UPDATE SKIP LOCKED) due
         WHERE d.id = due.id RETURNING d.id`,
      );
      if (!claimed.length) return 0;
      const rows = await this.prisma.notificationDelivery.findMany({ where: { id: { in: claimed.map((c) => c.id) } }, include: { channel: true }, orderBy: { createdAt: 'asc' } });
      await Promise.all(rows.map((r) => this.#send(r)));
      return rows.length;
    } finally {
      this.#busy.deliver = false;
    }
  }

  async #send(r: Awaited<ReturnType<PrismaClient['notificationDelivery']['findMany']>>[number] & { channel: { id: string; type: string; configEnc: string; enabled: boolean } }) {
    const now = Date.now();
    const recent = (this.#sentPerChannel.get(r.channelId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= this.#o.channelPerMinute) {
      // Over the channel's rate: try again shortly without counting an attempt.
      await this.prisma.notificationDelivery.update({ where: { id: r.id }, data: { status: 'pending', attempts: { decrement: 1 }, nextAttemptAt: new Date(now + 30_000) } });
      return;
    }
    recent.push(now);
    this.#sentPerChannel.set(r.channelId, recent);
    const fail = async (message: string, retryable: boolean) => {
      const last = !retryable || r.attempts >= this.#o.maxAttempts;
      const backoff = Math.min(30 * 60_000, 60_000 * 2 ** (r.attempts - 1));
      await this.prisma.notificationDelivery.update({
        where: { id: r.id },
        data: { status: last ? 'failed' : 'pending', lastError: message.slice(0, 500), nextAttemptAt: new Date(now + backoff) },
      });
      if (last) this.logger.warn({ deliveryId: r.id, channelId: r.channelId, error: message }, 'notification delivery failed');
    };
    if (!r.channel.enabled) return fail('channel disabled', false);
    if (!this.box) return fail('MOOONI_ENCRYPTION_KEY is not set', false);
    let config: ChannelConfig;
    try {
      config = JSON.parse(this.box.decrypt(r.channel.configEnc)) as ChannelConfig;
    } catch {
      return fail('channel settings cannot be decrypted (encryption key changed?)', false);
    }
    try {
      await this.sender.send(config, r.message as unknown as NotificationMessage);
      await this.prisma.notificationDelivery.update({ where: { id: r.id }, data: { status: 'sent', sentAt: new Date(), lastError: null } });
    } catch (err) {
      if (err instanceof DeliveryError) return fail(err.message, err.retryable);
      return fail((err as Error).message ?? 'error', true);
    }
  }
}
