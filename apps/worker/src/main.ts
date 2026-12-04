import { createLogger, loadConfig } from '@moooni/shared';
import { createPrisma } from '@moooni/database';
import { createPgPool } from '@moooni/telemetry-storage';
import { runAllMigrations, startWorker } from './index.ts';

const config = loadConfig();
const logger = createLogger('moooni-worker', config.logLevel);
if (config.migrateOnStart) await runAllMigrations(config.databaseUrl, { log: (m) => logger.info(m), clickhouseUrl: config.storage.clickhouseUrl });
const pool = createPgPool(config.databaseUrl, config.dbPoolMax);
const prisma = createPrisma({ url: config.databaseUrl, maxConnections: 2 });
const runtime = await startWorker(config, pool, prisma, logger);

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    logger.info({ sig }, 'shutting down');
    await runtime.stop();
    await prisma.$disconnect();
    await pool.end();
    process.exit(0);
  });
