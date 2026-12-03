import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.ts';

export * from './generated/prisma/client.ts';

export interface DatabaseOptions {
  url: string;
  /** Max pooled connections for this process. */
  maxConnections?: number;
}

export function createPrisma(opts: DatabaseOptions): PrismaClient {
  // The pg adapter sends and parses timestamps without their UTC offset, so a server whose TimeZone is not UTC would
  // store every DateTime shifted by its offset (invisible to Prisma-only round trips, wrong against SQL now()).
  // Pin the session to UTC.
  const adapter = new PrismaPg({ connectionString: opts.url, max: opts.maxConnections ?? 10, options: '-c TimeZone=UTC' });
  return new PrismaClient({ adapter });
}
