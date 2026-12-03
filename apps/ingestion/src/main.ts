import { createLogger, loadConfig } from '@moooni/shared';
import { createPrisma } from '@moooni/database';
import { createPgPool } from '@moooni/telemetry-storage';
import { SUPPORTED_EVENT_TYPES } from '@moooni/worker';
import { buildIngestionServer } from './index.ts';

const config = loadConfig();
const logger = createLogger('moooni-ingestion', config.logLevel);
const pool = createPgPool(config.databaseUrl, config.dbPoolMax);
const prisma = createPrisma({ url: config.databaseUrl, maxConnections: 4 });
const { app, runtime } = await buildIngestionServer(config, pool, prisma, logger, SUPPORTED_EVENT_TYPES);
await app.listen({ host: config.host, port: config.ingestionPort });

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.once(sig, async () => {
    logger.info({ sig }, 'shutting down');
    await app.close();
    await runtime.stop();
    await prisma.$disconnect();
    await pool.end();
    process.exit(0);
  });
