import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.ts';

export * from './generated/prisma/client.ts';

export interface DatabaseOptions {
  url: string;
  /** Max pooled connections for this process. */
  maxConnections?: number;
}

export function createPrisma(opts: DatabaseOptions): PrismaClient {
  const adapter = new PrismaPg({ connectionString: opts.url, max: opts.maxConnections ?? 10 });
  return new PrismaClient({ adapter });
}
