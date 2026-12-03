import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '@moooni/database';

/**
 * Daily visitor-hash salt shared by all ingestion replicas through the database.
 * Old salts are deleted by maintenance so yesterday's hashes can never be recomputed.
 */
export class DailySalt {
  readonly #prisma: PrismaClient;
  #cached: { day: string; salt: string } | null = null;
  constructor(prisma: PrismaClient) {
    this.#prisma = prisma;
  }
  async get(now = new Date()): Promise<string> {
    const day = now.toISOString().slice(0, 10);
    if (this.#cached?.day === day) return this.#cached.salt;
    const key = `analytics.salt.${day}`;
    await this.#prisma.$executeRaw`INSERT INTO system_settings (key, value, updated_at)
      VALUES (${key}, to_jsonb(${randomBytes(32).toString('hex')}::text), now()) ON CONFLICT (key) DO NOTHING`;
    const row = await this.#prisma.systemSetting.findUniqueOrThrow({ where: { key } });
    this.#cached = { day, salt: row.value as string };
    return this.#cached.salt;
  }
}
