import type { NormalizedEvent } from '@moooni/telemetry-schema';
import type { TenantScope } from './types.ts';

/** Filters shared by the performance queries. */
export interface PerfQuery extends TenantScope {
  from: Date;
  to: Date;
  environment?: string;
  /** Restrict to these ops (e.g. ['http.server'] or ['pageload', 'navigation']). */
  ops?: string[];
  excludeOps?: string[];
  name?: string;
  /** One application of the project; `null` = transactions sent with keys not tied to an application. */
  applicationId?: string | null;
}

/** Rollup rows store "no application" as the nil UUID (part of the key, so it cannot be NULL). */
export const NO_APPLICATION = '00000000-0000-0000-0000-000000000000';
export const fromRollupApp = (v: unknown): string | null => (!v || v === NO_APPLICATION ? null : String(v));

export interface PerfStats {
  /** Weighted by the SDK sample rate. */
  count: number;
  /** Per minute over the range. */
  throughput: number;
  errorRate: number;
  avg: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  p99: number | null;
}

export interface PerfPoint {
  ts: string;
  count: number;
  errors: number;
  p50: number | null;
  p95: number | null;
}

export interface TransactionRow extends PerfStats {
  name: string;
  op: string;
  /** The same name in two applications is two rows. */
  applicationId: string | null;
  /** Share of total time spent in this transaction (count × avg), 0–1. */
  impact: number;
}

export interface TransactionSample {
  traceId: string;
  spanId: string;
  ts: string;
  durationMs: number;
  status: string;
  httpStatus: number | null;
  release: string | null;
}

export interface VitalsRow {
  name: string;
  applicationId: string | null;
  count: number;
  lcp: number | null;
  fcp: number | null;
  cls: number | null;
  inp: number | null;
  ttfb: number | null;
}

export interface TraceTransaction {
  projectId: string;
  applicationId: string | null;
  eventId: string;
  spanId: string;
  parentSpanId: string | null;
  ts: string;
  durationMs: number;
  name: string;
  op: string;
  status: string;
  httpMethod: string | null;
  httpStatus: number | null;
  service: string | null;
  environment: string;
  release: string | null;
  measurements: { lcp: number | null; fcp: number | null; ttfb: number | null; inp: number | null; cls: number | null };
}

export interface TraceSpan {
  /** Project of the transaction the span belongs to: span ids come from senders and are only unique per project. */
  projectId: string;
  transactionSpanId: string;
  spanId: string;
  parentSpanId: string;
  ts: string;
  durationMs: number;
  op: string;
  description: string | null;
  status: string | null;
  data: Record<string, unknown> | null;
}

export interface TraceStore {
  /** Idempotent insert of TRANSACTION events (and their spans). Names must already be resolved. Returns rows stored. */
  insert(events: NormalizedEvent[]): Promise<number>;
  /**
   * Cardinality cap: maps names to themselves when known or when the project is under `cap` names (registering them),
   * otherwise to '<other>'.
   */
  resolveNames(scope: TenantScope, names: string[], cap: number): Promise<Map<string, string>>;
  /** Stats over the range; `exact` = computed from raw rows (else from hourly histograms). */
  stats(q: PerfQuery): Promise<PerfStats & { exact: boolean }>;
  series(q: PerfQuery, maxPoints?: number): Promise<{ stepSeconds: number; points: PerfPoint[] }>;
  transactions(q: PerfQuery, sort: 'impact' | 'count' | 'p95' | 'errorRate', limit: number): Promise<TransactionRow[]>;
  /** Slowest (or most recent) transactions of a name, with trace ids. */
  samples(q: PerfQuery & { name: string }, order: 'slowest' | 'recent', limit: number): Promise<TransactionSample[]>;
  /** Status code distribution of a transaction name. */
  statusCodes(q: PerfQuery & { name: string }): Promise<{ status: number | null; count: number }[]>;
  /** Web Vitals p75 per page (pageload / navigation transactions; raw data only). */
  vitals(q: PerfQuery): Promise<VitalsRow[]>;
  /** All segments and spans of a trace within an organization. */
  trace(organizationId: string, traceId: string): Promise<{ transactions: TraceTransaction[]; spans: TraceSpan[] }>;
  /** (Re)computes the hourly rollup for the hour starting at `hour`. */
  rollupHour(hour: Date): Promise<void>;
}
