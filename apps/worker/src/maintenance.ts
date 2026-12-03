import type { Logger } from '@moooni/shared';
import type { RetentionManager } from '@moooni/telemetry-storage';
import type { PrismaClient } from '@moooni/database';

/** Hourly housekeeping: partitions ahead of time, retention, expired sessions. */
export class Maintenance {
  #timer: NodeJS.Timeout | null = null;
  readonly #retention: RetentionManager;
  readonly #prisma: PrismaClient;
  readonly #logger: Logger;
  constructor(retention: RetentionManager, prisma: PrismaClient, logger: Logger) {
    this.#retention = retention;
    this.#prisma = prisma;
    this.#logger = logger;
  }
  async runOnce(): Promise<void> {
    await this.#retention.ensurePartitions();
    const { dropped } = await this.#retention.applyRetention();
    if (dropped.length) this.#logger.info({ dropped }, 'retention dropped partitions');
    const { count } = await this.#prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    if (count) this.#logger.info({ count }, 'expired sessions removed');
  }
  start(intervalMs = 3_600_000): void {
    this.#timer ??= setInterval(
      () => void this.runOnce().catch((err) => this.#logger.error({ err }, 'maintenance failed')),
      intervalMs,
    );
    this.#timer.unref();
  }
  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
