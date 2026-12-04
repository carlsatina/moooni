import type { PrismaClient } from '@moooni/database';
import { RETENTION_CATEGORIES, effectiveRetention, parseRetention, type Logger, type RetentionDays } from '@moooni/shared';
import type { TenantRetentionPurge } from '@moooni/telemetry-storage';

const DAY = 86_400_000;

/**
 * Per-organization / per-project retention (ADR 0027): deletes raw telemetry older than the effective retention for
 * every project whose effective retention is shorter than the platform's. Platform retention (whole partitions / TTL)
 * handles everything else.
 */
export class TenantRetentionJob {
  readonly #prisma: PrismaClient;
  readonly #purge: TenantRetentionPurge;
  readonly #platform: RetentionDays;
  readonly #logger: Logger;
  constructor(prisma: PrismaClient, purge: TenantRetentionPurge, platform: RetentionDays, logger: Logger) {
    this.#prisma = prisma;
    this.#purge = purge;
    this.#platform = platform;
    this.#logger = logger;
  }

  async run(now = new Date()): Promise<void> {
    const projects = await this.#prisma.project.findMany({
      select: { id: true, organizationId: true, retentionDays: true, organization: { select: { retentionDays: true } } },
    });
    for (const p of projects) {
      const eff = effectiveRetention(this.#platform, parseRetention(p.organization.retentionDays), parseRetention(p.retentionDays));
      for (const c of RETENTION_CATEGORIES) {
        if (eff[c] >= this.#platform[c]) continue;
        const before = new Date(now.getTime() - eff[c] * DAY);
        try {
          const deleted = await this.#purge.purge(p.organizationId, p.id, c, before);
          if (deleted) this.#logger.info({ projectId: p.id, category: c, days: eff[c], deleted }, 'tenant retention applied');
        } catch (err) {
          // One project's failure must not stop the others; the next hourly run retries.
          this.#logger.error({ err, projectId: p.id, category: c }, 'tenant retention failed');
        }
      }
    }
  }
}
