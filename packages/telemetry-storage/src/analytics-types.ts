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

/** One visit (cookie-free session id: per browser tab, ends after 30 minutes without activity). */
export interface SessionRow {
  sessionId: string;
  firstSeen: string;
  lastSeen: string;
  pageviews: number;
  events: number;
  durationSec: number;
  /** First and last page viewed; null when the session has custom events only. */
  entry: string | null;
  exit: string | null;
  referrer: string | null;
  country: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
}

export interface SessionQuery extends AnalyticsFilter {
  /** Matches sessions with an event whose page, title, event name, referrer, country, browser, OS or device contains it. */
  search?: string;
  limit: number;
  /** Continue after this session (ordered by last activity, newest first). */
  after?: { lastSeen: Date; sessionId: string };
}

export interface SessionEvent {
  ts: string;
  type: 'pageview' | 'event';
  path: string;
  title: string | null;
  name: string | null;
  referrer: string | null;
  properties: Record<string, unknown> | null;
}

export const MAX_SESSION_EVENTS = 1000;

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
  /** Sessions with at least one event matching the filter in the range; `total` counts them all. */
  sessions(q: SessionQuery): Promise<{ items: SessionRow[]; total: number }>;
  /** A session's page views and custom events in time order (at most MAX_SESSION_EVENTS). */
  sessionEvents(scope: TenantScope & { from: Date; to: Date }, sessionId: string): Promise<SessionEvent[]>;
  /** First and last analytics event of each of these sessions within the range; sessions without any are left out. */
  sessionSpans(scope: TenantScope & { from: Date; to: Date }, sessionIds: string[]): Promise<Map<string, { first: Date; last: Date }>>;
  /** Recompute daily rollups for the given UTC day (idempotent). */
  rollupDay(day: Date): Promise<number>;
}
