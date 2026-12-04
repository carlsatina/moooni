import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runSqlMigrations } from '@moooni/shared';
import { QUEUE_MIGRATIONS } from '@moooni/queue';
import { TELEMETRY_MIGRATIONS, createPgPool, createClickHouse, runClickHouseMigrations } from '@moooni/telemetry-storage';

const databaseDir = fileURLToPath(new URL('../../../packages/database', import.meta.url));

function prismaDeploy(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(`${databaseDir}/node_modules/.bin/prisma`, ['migrate', 'deploy'], {
      cwd: databaseDir,
      env: { ...process.env, DATABASE_URL: url },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`prisma migrate deploy failed:\n${out}`)),
    );
  });
}

/** Applies Prisma migrations then the SQL migrations for the ingest and telemetry schemas. */
export async function runAllMigrations(
  url: string,
  opts: { prisma?: boolean; log?: (msg: string) => void; clickhouseUrl?: string | undefined } = {},
): Promise<void> {
  const log = opts.log ?? (() => {});
  if (opts.prisma !== false) {
    await prismaDeploy(url);
    log('prisma migrations applied');
  }
  const pool = createPgPool(url, 2);
  try {
    const q = await runSqlMigrations(pool, 'queue', QUEUE_MIGRATIONS);
    const t = await runSqlMigrations(pool, 'telemetry', TELEMETRY_MIGRATIONS);
    log(`sql migrations applied: ${[...q, ...t].join(', ') || 'none pending'}`);
  } finally {
    await pool.end();
  }
  if (opts.clickhouseUrl) {
    const ch = createClickHouse(opts.clickhouseUrl);
    try {
      const c = await runClickHouseMigrations(ch);
      log(`clickhouse migrations applied: ${c.join(', ') || 'none pending'}`);
    } finally {
      await ch.close();
    }
  }
}
