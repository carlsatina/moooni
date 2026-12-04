import type { NormalizedEvent } from '@moooni/telemetry-schema';

/** Every telemetry query is tenant-scoped; implementations must filter on both ids. */
export interface TenantScope {
  organizationId: string;
  projectId: string;
}

export interface LogQuery extends TenantScope {
  from: Date;
  to: Date;
  minSeverity?: number;
  severities?: number[];
  services?: string[];
  environment?: string;
  applicationId?: string;
  hostId?: string;
  containerId?: string;
  traceId?: string;
  requestId?: string;
  /** Token-based full-text search over the message. */
  search?: string;
  /** Exact-match filters on attribute values (string comparison). */
  attributes?: Record<string, string>;
  cursor?: string;
  limit: number;
}

export interface LogRecord {
  eventId: string;
  ts: string;
  receivedAt: string;
  severity: number;
  applicationId: string | null;
  service: string | null;
  environment: string | null;
  release: string | null;
  hostId: string | null;
  containerId: string | null;
  sessionId: string | null;
  requestId: string | null;
  traceId: string | null;
  spanId: string | null;
  message: string;
  attributes: Record<string, unknown>;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface HistogramBucket {
  ts: string;
  counts: Record<number, number>;
}

export type TailQuery = Omit<LogQuery, 'cursor' | 'limit' | 'from' | 'to'>;

export interface LogStore {
  /** Bytes the log events take on disk (System health page). */
  sizeBytes(): Promise<number>;
  /** Idempotent bulk insert (duplicates by event id are ignored). Returns rows actually inserted. */
  insert(events: NormalizedEvent[]): Promise<number>;
  query(q: LogQuery): Promise<Page<LogRecord>>;
  /** Live tail: events received after `since` (arrival order, oldest first). Callers de-duplicate by event id. */
  tail(q: TailQuery, since: Date, limit: number): Promise<LogRecord[]>;
  histogram(
    q: Omit<LogQuery, 'cursor' | 'limit'>,
    buckets: number,
  ): Promise<{ bucketSeconds: number; buckets: HistogramBucket[] }>;
  services(scope: TenantScope, from: Date, to: Date): Promise<string[]>;
  /** Exact number of logs matching the filters (alerting; keep ranges short). */
  count(q: Omit<LogQuery, 'cursor' | 'limit'>): Promise<number>;
  /** Event counts per severity for an organization (optionally one project). */
  severityCounts(
    organizationId: string,
    projectId: string | null,
    from: Date,
    to: Date,
  ): Promise<Record<number, number>>;
}

/** Internal self-monitoring counters, aggregated per minute. */
/** Accepted events of one organization, project, UTC day (YYYY-MM-DD) and event type (ADR 0026). */
export interface UsageRow {
  organizationId: string;
  projectId: string;
  day: string;
  eventType: string;
  events: number;
}

export interface UsageStore {
  /** Adds counts (upsert); called by ingestion replicas with buffered counts. */
  increment(rows: UsageRow[]): Promise<void>;
  /** Total events per organization over [fromDay, toDay] (inclusive). */
  totals(organizationIds: string[], fromDay: string, toDay: string): Promise<Map<string, number>>;
  daily(organizationId: string, fromDay: string, toDay: string): Promise<UsageRow[]>;
  /** Events per organization and event type over [fromDay, toDay], for every organization (platform reports). */
  byOrganization(fromDay: string, toDay: string): Promise<{ organizationId: string; eventType: string; events: number }[]>;
}

export interface PlatformMetricsStore {
  increment(values: Record<string, number>, at?: Date): Promise<void>;
  /** Per-minute series for the given metrics. */
  series(metrics: string[], from: Date, to: Date): Promise<{ metric: string; ts: string; value: number }[]>;
}

/** Partition creation and retention for time-partitioned tables. */
export interface RetentionManager {
  ensurePartitions(now?: Date): Promise<void>;
  applyRetention(now?: Date): Promise<{ dropped: string[] }>;
}
