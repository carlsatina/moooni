import type { Mailer } from '@moooni/notifications';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { PrismaClient, OrgRole } from '@moooni/database';
import type { Config, Logger } from '@moooni/shared';
import type { ClickHouseClient, AnalyticsStore, ArtifactStore, IssueStore, LogStore, PlatformMetricsStore, UsageStore, Pool, MetricStore, UptimeStore, TraceStore } from '@moooni/telemetry-storage';
import type { RateLimiter, TelemetryQueue } from '@moooni/queue';

export type App = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  FastifyBaseLogger,
  TypeBoxTypeProvider
>;

export interface Services {
  config: Config;
  prisma: PrismaClient;
  pool: Pool;
  logger: Logger;
  logs: LogStore;
  analytics: AnalyticsStore;
  issues: IssueStore;
  artifacts: ArtifactStore;
  platformMetrics: PlatformMetricsStore;
  usage: UsageStore;
  infraMetrics: MetricStore;
  uptime: UptimeStore;
  traces: TraceStore;
  queue: TelemetryQueue;
  /** Rate limits (ADR 0040): shared in Redis with the Redis queue, process-local otherwise. */
  limiter: RateLimiter;
  /** Set when STORAGE_DRIVER=clickhouse (deletions must purge it too). */
  clickhouse?: ClickHouseClient | undefined;
  /** Account e-mails (invitations, password resets). Default: SMTP from the configuration, null without SMTP_URL. */
  mailer?: Mailer | null;
}

export type Principal =
  | {
      kind: 'user';
      userId: string;
      email: string;
      name: string;
      isSuperAdmin: boolean;
      sessionId: string;
      csrfToken: string;
    }
  | {
      kind: 'apiKey';
      apiKeyId: string;
      organizationId: string;
      /** ADMIN_API keys act as ADMIN, READ_ONLY keys as VIEWER, within their organization only. */
      role: OrgRole;
    };

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
}
