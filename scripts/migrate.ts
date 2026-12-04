/**
 * Applies all migrations: Prisma (configuration schema) then SQL migrations for ingest/telemetry.
 * Used by `pnpm db:migrate`, container start (MIGRATE_ON_START=true) and integration tests.
 */
import { runAllMigrations } from '../apps/worker/src/migrate.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
await runAllMigrations(url, { prisma: true, log: console.log, clickhouseUrl: process.env.CLICKHOUSE_URL || undefined });
