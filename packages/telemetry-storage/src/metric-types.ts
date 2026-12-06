import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { TenantScope } from './types.ts';
import type { AppMetricInfo, AppMetricRow, AppMetricSeriesInfo } from './app-metrics.ts';

export interface HostPoint {
  ts: string;
  cpu: number | null;
  cpuMax: number | null;
  memPct: number | null;
  memPctMax: number | null;
  load1: number | null;
  diskUsedPct: number | null;
  diskReadBps: number | null;
  diskWriteBps: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
}

export interface ContainerPoint {
  ts: string;
  cpu: number | null;
  cpuMax: number | null;
  memUsed: number | null;
  memUsedMax: number | null;
  memPct: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
  blkReadBps: number | null;
  blkWriteBps: number | null;
}

export interface HostLatest {
  hostId: string;
  ts: string;
  cpuPct: number | null;
  memPct: number | null;
  memUsed: number | null;
  memTotal: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  diskUsedPct: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
  cores: number | null;
  processes: number | null;
  uptimeSec: number | null;
  details: Record<string, unknown>;
}

export interface ContainerLatest {
  containerId: string;
  name: string;
  state: string;
  ts: string;
  cpuPct: number | null;
  memUsed: number | null;
  memLimit: number | null;
  memPct: number | null;
  netRxBps: number | null;
  netTxBps: number | null;
  blkReadBps: number | null;
  blkWriteBps: number | null;
}

export interface Series<P> {
  stepSeconds: number;
  /** raw samples, hourly rollups, or both (rollups for older hours) */
  source: 'raw' | 'rollup' | 'hybrid';
  points: P[];
}

/** One application process (Node SDK runtime metrics, ADR 0017): its latest sample. */
export interface ProcessInstance {
  service: string;
  environment: string;
  hostId: string;
  pid: number;
  runtime: string;
  runtimeVersion: string;
  release: string | null;
  firstSeen: string;
  lastSeen: string;
  uptimeSec: number | null;
  cpuPct: number | null;
  rss: number | null;
  heapUsed: number | null;
  heapTotal: number | null;
  eventLoopP99Ms: number | null;
  eventLoopUtilization: number | null;
}

/** A bucket over all processes of a service: averages across samples, maxima of the worst process. */
export interface ProcessPoint {
  ts: string;
  instances: number;
  cpu: number | null;
  cpuMax: number | null;
  rss: number | null;
  rssMax: number | null;
  heapUsed: number | null;
  heapTotal: number | null;
  eventLoopP99: number | null;
  eventLoopMax: number | null;
  eventLoopUtilization: number | null;
  /** GC pause per process per minute. */
  gcPauseMsPerMin: number | null;
}

export interface ProcessQuery extends TenantScope {
  from: Date;
  to: Date;
  service?: string;
  environment?: string;
}

/** Infrastructure metrics from the agent (ADR 0013). */
export interface MetricStore {
  /** Idempotent insert of METRIC events (kind host | containers). Returns events with at least one stored row. */
  insert(events: NormalizedEvent[]): Promise<number>;
  /** Latest host sample per host within the last 15 minutes. */
  latestHosts(scope: TenantScope, hostIds?: string[]): Promise<Map<string, HostLatest>>;
  hostSeries(scope: TenantScope, hostId: string, from: Date, to: Date, maxPoints?: number): Promise<Series<HostPoint>>;
  /** Latest sample per container on a host within the last 15 minutes. */
  latestContainers(scope: TenantScope, hostId: string): Promise<ContainerLatest[]>;
  containerSeries(scope: TenantScope, hostId: string, containerId: string, from: Date, to: Date, maxPoints?: number): Promise<Series<ContainerPoint>>;
  /** Alerting: per host averages over the last `minutes` (disk = fullest volume, max over the window). */
  hostAggregates(projectIds: string[], minutes: number): Promise<{ projectId: string; hostId: string; samples: number; cpu: number | null; memory: number | null; disk: number | null; load1: number | null; swap: number | null }[]>;
  /** (Re)computes the hourly rollups for the hour starting at `hour`. */
  rollupHour(hour: Date): Promise<void>;
  /** Application processes (kind=process) seen in the range, newest sample each, newest first. */
  processInstances(q: ProcessQuery, limit?: number): Promise<ProcessInstance[]>;
  /** Services that sent process metrics in the range, with their process count. */
  processServices(q: ProcessQuery): Promise<{ service: string; instances: number; lastSeen: string }[]>;
  processSeries(q: ProcessQuery, maxPoints?: number): Promise<{ stepSeconds: number; points: ProcessPoint[] }>;

  // ---------- application metrics from OpenTelemetry (ADR 0046) ----------
  /** Metrics seen in the range, by name (at most 1000). */
  appMetrics(scope: TenantScope, from: Date, to: Date): Promise<AppMetricInfo[]>;
  /** Distinct series of a metric seen in the range (at most `limit`). */
  appMetricSeries(scope: TenantScope, name: string, from: Date, to: Date, limit: number): Promise<AppMetricSeriesInfo[]>;
  /** Points of the given series in [from, to), sorted by series and time; at most `limit` rows. */
  appMetricPoints(scope: TenantScope, name: string, series: string[], from: Date, to: Date, limit: number): Promise<AppMetricRow[]>;
}
