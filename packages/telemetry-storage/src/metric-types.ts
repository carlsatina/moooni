import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { TenantScope } from './types.ts';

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
}
