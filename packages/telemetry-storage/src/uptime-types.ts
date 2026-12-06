import type { TenantScope } from './types.ts';

export interface UptimeResult {
  organizationId: string;
  projectId: string;
  monitorId: string;
  ts: Date;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  region?: string;
}

export interface UptimeCheckRow {
  ts: string;
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
}

export interface UptimeBucket {
  ts: string;
  checks: number;
  failures: number;
  latencyAvg: number | null;
  latencyP95: number | null;
}

export interface Interval {
  from: Date;
  to: Date;
}

export interface Availability {
  monitorId: string;
  /** Share of observed time the monitor was up, excluding maintenance (null when nothing was observed). */
  uptimePct: number | null;
  downtimeSec: number;
  observedSec: number;
  outages: number;
  checks: number;
  failures: number;
  latencyAvg: number | null;
  latencyP50: number | null;
  latencyP95: number | null;
  latencyP99: number | null;
}

/** One UTC day of a monitor's availability (status pages). */
export interface DailyUptime {
  /** YYYY-MM-DD (UTC). */
  day: string;
  /** null when the monitor was not observed that day (not created yet, paused, all maintenance). */
  uptimePct: number | null;
  downtimeSec: number;
  /** Time the monitor was watched that day, maintenance excluded. */
  observedSec: number;
  outages: number;
}

export interface Outage {
  from: string;
  to: string | null;
  durationSec: number;
  error: string | null;
}

/** Uptime check results, status history and reports (ADR 0014). */
export interface UptimeStore {
  insert(results: UptimeResult[]): Promise<void>;
  /** Records a confirmed status change (up | down | paused). */
  recordStatus(scope: TenantScope, monitorId: string, ts: Date, status: string, error: string | null): Promise<void>;
  /** Most recent checks per monitor (newest first), for status bars. */
  recent(scope: TenantScope, monitorIds: string[], perMonitor: number): Promise<Map<string, UptimeCheckRow[]>>;
  checks(scope: TenantScope, monitorId: string, from: Date, to: Date, limit: number, failuresOnly?: boolean): Promise<UptimeCheckRow[]>;
  series(scope: TenantScope, monitorId: string, from: Date, to: Date, maxPoints?: number): Promise<{ stepSeconds: number; points: UptimeBucket[] }>;
  /** Time-weighted availability per monitor over [from, to), with maintenance intervals excluded. */
  availability(scope: TenantScope, monitorIds: string[], from: Date, to: Date, maintenance?: Map<string, Interval[]>): Promise<Availability[]>;
  outages(scope: TenantScope, monitorId: string, from: Date, to: Date): Promise<Outage[]>;
  /** Availability per monitor for each UTC day from `fromDay` (midnight UTC) through today, from confirmed status changes. */
  dailyUptime(scope: TenantScope, monitorIds: string[], fromDay: Date, maintenance?: Map<string, Interval[]>): Promise<Map<string, DailyUptime[]>>;
  /** (Re)computes daily figures for one UTC day. */
  rollupDay(day: Date): Promise<void>;
}
