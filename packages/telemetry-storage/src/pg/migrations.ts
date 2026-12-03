import type { SqlMigration } from '@moooni/shared';

export const TELEMETRY_MIGRATIONS: SqlMigration[] = [
  {
    name: '0001_logs',
    sql: `
CREATE SCHEMA IF NOT EXISTS telemetry;
CREATE TABLE telemetry.logs (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  application_id  uuid,
  event_id        uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  received_at     timestamptz NOT NULL,
  severity        smallint    NOT NULL,
  service         text,
  environment     text,
  release         text,
  host_id         text,
  container_id    text,
  session_id      text,
  request_id      text,
  trace_id        text,
  span_id         text,
  message         text        NOT NULL,
  attributes      jsonb       NOT NULL DEFAULT '{}'
) PARTITION BY RANGE (ts);
-- Idempotency (ADR 0005). Must contain the partition key.
CREATE UNIQUE INDEX logs_dedup_idx ON telemetry.logs (project_id, event_id, ts);
-- Keyset pagination: newest first.
CREATE INDEX logs_project_ts_idx ON telemetry.logs (project_id, ts DESC, event_id DESC);
CREATE INDEX logs_message_fts_idx ON telemetry.logs USING gin (to_tsvector('simple', message));
CREATE INDEX logs_trace_idx ON telemetry.logs (project_id, trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX logs_request_idx ON telemetry.logs (project_id, request_id) WHERE request_id IS NOT NULL;

CREATE TABLE telemetry.platform_metrics (
  bucket timestamptz      NOT NULL,
  metric text             NOT NULL,
  value  double precision NOT NULL,
  PRIMARY KEY (metric, bucket)
);
`,
  },
  {
    name: '0002_analytics',
    sql: `
-- Raw page views and custom events. IP addresses are never stored (ADR 0006).
CREATE TABLE telemetry.analytics_events (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  application_id  uuid,
  event_id        uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  received_at     timestamptz NOT NULL,
  event_type      smallint    NOT NULL, -- 1 = page view, 2 = custom event
  session_id      text        NOT NULL,
  visitor_hash    text        NOT NULL,
  environment     text,
  path            text        NOT NULL,
  title           text,
  event_name      text,
  referrer_domain text,
  utm_source      text,
  utm_medium      text,
  utm_campaign    text,
  utm_term        text,
  utm_content     text,
  country         text,
  browser         text,
  os              text,
  device          text,
  screen          text,
  language        text,
  properties      jsonb
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX analytics_dedup_idx ON telemetry.analytics_events (project_id, event_id, ts);
CREATE INDEX analytics_project_ts_idx ON telemetry.analytics_events (project_id, ts);
CREATE INDEX analytics_session_idx ON telemetry.analytics_events (project_id, session_id, ts);

-- Daily rollups (ADR 0009). application_id uses the nil UUID for events without an application.
-- dimension '' with value '' holds the day's totals.
CREATE TABLE telemetry.analytics_daily (
  organization_id uuid   NOT NULL,
  project_id      uuid   NOT NULL,
  application_id  uuid   NOT NULL,
  day             date   NOT NULL,
  dimension       text   NOT NULL,
  value           text   NOT NULL,
  pageviews       bigint NOT NULL,
  events          bigint NOT NULL,
  visitors        bigint NOT NULL,
  sessions        bigint NOT NULL,
  bounces         bigint NOT NULL,
  duration_sec    bigint NOT NULL,
  PRIMARY KEY (project_id, day, application_id, dimension, value)
);
`,
  },
];
