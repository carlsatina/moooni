import type { TenantScope } from './types.ts';

export const ANALYTICS_DIMENSIONS = [
  'path',
  'entry',
  'exit',
  'title',
  'referrer',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'country',
  'browser',
  'os',
  'device',
  'screen',
  'language',
  'event',
] as const;
export type AnalyticsDimension = (typeof ANALYTICS_DIMENSIONS)[number];

/** Dimensions kept in daily rollups (others are answered from raw events only). */
export const ROLLUP_DIMENSIONS: readonly AnalyticsDimension[] = [
  'path',
  'entry',
  'exit',
  'referrer',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'country',
  'browser',
  'os',
  'device',
  'event',
];

export interface AnalyticsFilter extends TenantScope {
  from: Date;
  to: Date;
  applicationId?: string;
  environment?: string;
  path?: string;
  referrer?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  country?: string;
  browser?: string;
  os?: string;
  device?: string;
  event?: string;
}

export interface AnalyticsSummary {
  pageviews: number;
  events: number;
  /** Distinct daily visitor hashes, summed over days: an estimate, never an exact person count. */
  visitors: number;
  sessions: number;
  bounces: number;
  totalDurationSec: number;
  /** 'raw' or 'rollup' — which storage answered. */
  source: 'raw' | 'rollup';
}

export interface AnalyticsPoint {
  ts: string;
  pageviews: number;
  visitors: number;
  sessions: number;
}

export interface BreakdownRow {
  value: string;
  pageviews: number;
  events: number;
  visitors: number;
  sessions: number;
}

export interface FunnelStep {
  type: 'path' | 'event';
  value: string;
}

export interface AnalyticsStore {
  insert(events: import('@moooni/telemetry-schema').NormalizedEvent[]): Promise<number>;
  summary(f: AnalyticsFilter): Promise<AnalyticsSummary>;
  timeseries(f: AnalyticsFilter, unit: 'hour' | 'day', tz?: string): Promise<AnalyticsPoint[]>;
  breakdown(f: AnalyticsFilter, dimension: AnalyticsDimension, limit: number): Promise<BreakdownRow[]>;
  realtime(scope: TenantScope & { applicationId?: string }): Promise<{
    visitors: number;
    pageviews: number;
    series: { ts: string; pageviews: number }[];
    pages: { value: string; visitors: number }[];
    referrers: { value: string; visitors: number }[];
    countries: { value: string; visitors: number }[];
  }>;
  funnel(f: AnalyticsFilter, steps: FunnelStep[], windowMinutes: number): Promise<{ step: number; sessions: number }[]>;
  journeys(f: AnalyticsFilter, limit: number): Promise<{ from: string; to: string; sessions: number }[]>;
  goals(f: AnalyticsFilter, goals: { id: string; type: 'PATH' | 'EVENT'; value: string }[]): Promise<{ id: string; sessions: number; conversions: number }[]>;
  /** Recompute daily rollups for the given UTC day (idempotent). */
  rollupDay(day: Date): Promise<number>;
}
