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
  {
    name: '0003_errors',
    sql: `
-- Issues are mutable workflow state and stay in PostgreSQL in every deployment profile (ADR 0010).
CREATE TABLE telemetry.issues (
  id              uuid PRIMARY KEY,
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  fingerprint     text        NOT NULL,
  title           text        NOT NULL,
  culprit         text,
  exception_type  text        NOT NULL,
  level           text        NOT NULL DEFAULT 'error',
  status          text        NOT NULL DEFAULT 'unresolved' CHECK (status IN ('unresolved', 'resolved', 'ignored')),
  grouping        text        NOT NULL,
  first_seen      timestamptz NOT NULL,
  last_seen       timestamptz NOT NULL,
  times_seen      bigint      NOT NULL DEFAULT 0,
  first_release   text,
  last_release    text,
  environments    text[]      NOT NULL DEFAULT '{}',
  resolved_at     timestamptz,
  regressed_at    timestamptz,
  assignee_id     uuid REFERENCES public.users (id) ON DELETE SET NULL,
  UNIQUE (project_id, fingerprint)
);
CREATE INDEX issues_project_last_seen_idx ON telemetry.issues (project_id, status, last_seen DESC, id);
CREATE INDEX issues_project_first_seen_idx ON telemetry.issues (project_id, first_seen DESC, id);
CREATE INDEX issues_title_fts_idx ON telemetry.issues USING gin (to_tsvector('simple', title || ' ' || coalesce(culprit, '')));

-- Error occurrences (append-only, partitioned by day like logs).
CREATE TABLE telemetry.error_events (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  application_id  uuid,
  issue_id        uuid        NOT NULL,
  event_id        uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  received_at     timestamptz NOT NULL,
  level           text        NOT NULL,
  environment     text,
  release         text,
  service         text,
  host_id         text,
  session_id      text,
  request_id      text,
  trace_id        text,
  span_id         text,
  user_id         text,
  title           text        NOT NULL,
  data            jsonb       NOT NULL,
  attributes      jsonb       NOT NULL DEFAULT '{}'
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX error_events_dedup_idx ON telemetry.error_events (project_id, event_id, ts);
CREATE INDEX error_events_issue_idx ON telemetry.error_events (issue_id, ts DESC, event_id);
CREATE INDEX error_events_trace_idx ON telemetry.error_events (project_id, trace_id) WHERE trace_id IS NOT NULL;

-- Hourly occurrence counts per issue (sparklines, charts, "events in range"). Kept as long as issues.
CREATE TABLE telemetry.issue_hourly (
  issue_id   uuid        NOT NULL REFERENCES telemetry.issues (id) ON DELETE CASCADE,
  hour       timestamptz NOT NULL,
  count      bigint      NOT NULL,
  PRIMARY KEY (issue_id, hour)
);

-- Timeline: first seen, regressions, status changes, assignment, comments.
CREATE TABLE telemetry.issue_activity (
  id        uuid PRIMARY KEY,
  issue_id  uuid        NOT NULL REFERENCES telemetry.issues (id) ON DELETE CASCADE,
  ts        timestamptz NOT NULL DEFAULT now(),
  user_id   uuid REFERENCES public.users (id) ON DELETE SET NULL,
  kind      text        NOT NULL,
  data      jsonb       NOT NULL DEFAULT '{}'
);
CREATE INDEX issue_activity_issue_idx ON telemetry.issue_activity (issue_id, ts);
`,
  },
  {
    name: '0004_log_volume',
    sql: `
-- Log counts per 5-minute slot, service, environment and severity: serves the histogram, services list and
-- severity counts over long ranges without scanning raw logs. Maintained in the same statement as each log insert.
CREATE TABLE telemetry.log_volume (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  slot            timestamptz NOT NULL,
  service         text        NOT NULL,
  environment     text        NOT NULL,
  severity        smallint    NOT NULL,
  n               bigint      NOT NULL,
  PRIMARY KEY (project_id, slot, service, environment, severity)
);
CREATE INDEX log_volume_org_slot_idx ON telemetry.log_volume (organization_id, slot);

INSERT INTO telemetry.log_volume
SELECT organization_id, project_id, to_timestamp(floor(extract(epoch FROM ts) / 300) * 300), coalesce(service, ''),
       coalesce(environment, ''), severity, count(*)
FROM telemetry.logs GROUP BY 1, 2, 3, 4, 5, 6;
`,
  },
  {
    name: '0005_infra_metrics',
    sql: `
-- Host samples from the infrastructure agent (one row per METRIC kind=host event). Typed columns serve charts;
-- per-device detail (disks, disk I/O, interfaces, temperatures) is kept as JSON for the latest-state tables.
CREATE TABLE telemetry.metrics_host (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  host_id         text        NOT NULL,
  event_id        uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  cpu_pct         real,
  cpu_user        real,
  cpu_system      real,
  cpu_iowait      real,
  cpu_steal       real,
  cores           smallint,
  load1           real,
  load5           real,
  load15          real,
  mem_total       bigint,
  mem_used        bigint,
  mem_pct         real,
  swap_total      bigint,
  swap_used       bigint,
  disk_used_pct   real,
  disk_read_bps   real,
  disk_write_bps  real,
  net_rx_bps      real,
  net_tx_bps      real,
  processes       integer,
  uptime_sec      bigint,
  details         jsonb       NOT NULL DEFAULT '{}'
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX metrics_host_dedup_idx ON telemetry.metrics_host (project_id, host_id, event_id, ts);
CREATE INDEX metrics_host_host_ts_idx ON telemetry.metrics_host (project_id, host_id, ts DESC);

CREATE TABLE telemetry.metrics_container (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  host_id         text        NOT NULL,
  container_id    text        NOT NULL,
  event_id        uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  name            text        NOT NULL,
  state           text        NOT NULL,
  cpu_pct         real,
  mem_used        bigint,
  mem_limit       bigint,
  mem_pct         real,
  net_rx_bps      real,
  net_tx_bps      real,
  blk_read_bps    real,
  blk_write_bps   real
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX metrics_container_dedup_idx ON telemetry.metrics_container (project_id, event_id, container_id, ts);
CREATE INDEX metrics_container_ts_idx ON telemetry.metrics_container (project_id, host_id, container_id, ts DESC);

-- Hourly rollups (ADR 0013); recomputed idempotently by the worker for recent hours.
CREATE TABLE telemetry.metrics_host_1h (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  host_id         text        NOT NULL,
  hour            timestamptz NOT NULL,
  samples         integer     NOT NULL,
  cpu_avg real, cpu_max real, mem_pct_avg real, mem_pct_max real, load1_avg real, load1_max real,
  disk_used_pct_max real, disk_read_avg real, disk_write_avg real, net_rx_avg real, net_tx_avg real,
  PRIMARY KEY (project_id, host_id, hour)
);
CREATE TABLE telemetry.metrics_container_1h (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  host_id         text        NOT NULL,
  container_id    text        NOT NULL,
  hour            timestamptz NOT NULL,
  samples         integer     NOT NULL,
  cpu_avg real, cpu_max real, mem_used_avg real, mem_used_max real, mem_pct_avg real,
  net_rx_avg real, net_tx_avg real, blk_read_avg real, blk_write_avg real,
  PRIMARY KEY (project_id, host_id, container_id, hour)
);
`,
  },
  {
    name: '0006_uptime',
    sql: `
-- One row per uptime check (ADR 0014).
CREATE TABLE telemetry.uptime_results (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  monitor_id      uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  ok              boolean     NOT NULL,
  status_code     smallint,
  latency_ms      integer     NOT NULL,
  error           text,
  region          text        NOT NULL DEFAULT ''
) PARTITION BY RANGE (ts);
CREATE INDEX uptime_results_monitor_ts_idx ON telemetry.uptime_results (monitor_id, ts DESC);

-- Daily per-monitor figures for long-range reports (latency percentiles are exact per day).
CREATE TABLE telemetry.uptime_daily (
  organization_id uuid    NOT NULL,
  project_id      uuid    NOT NULL,
  monitor_id      uuid    NOT NULL,
  day             date    NOT NULL,
  checks          integer NOT NULL,
  failures        integer NOT NULL,
  latency_avg     real,
  latency_p50     real,
  latency_p95     real,
  latency_max     integer,
  PRIMARY KEY (monitor_id, day)
);
CREATE INDEX uptime_daily_project_day_idx ON telemetry.uptime_daily (project_id, day);

-- Confirmed status transitions (up, down, paused): time-weighted availability and outage history.
CREATE TABLE telemetry.uptime_state_changes (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  monitor_id      uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  status          text        NOT NULL,
  error           text
);
CREATE INDEX uptime_state_changes_monitor_ts_idx ON telemetry.uptime_state_changes (monitor_id, ts);
`,
  },
  {
    name: '0007_traces',
    sql: `
-- One row per transaction (trace segment), ADR 0016. Spans are stored separately for the waterfall.
CREATE TABLE telemetry.transactions (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  application_id  uuid,
  event_id        uuid        NOT NULL,
  trace_id        text        NOT NULL,
  span_id         text        NOT NULL,
  parent_span_id  text,
  ts              timestamptz NOT NULL,
  duration_ms     real        NOT NULL,
  name            text        NOT NULL,
  op              text        NOT NULL,
  status          text        NOT NULL DEFAULT 'ok',
  is_error        boolean     NOT NULL DEFAULT false,
  http_method     text,
  http_status     smallint,
  environment     text        NOT NULL DEFAULT '',
  release         text,
  service         text,
  session_id      text,
  sample_weight   real        NOT NULL DEFAULT 1,
  span_count      integer     NOT NULL DEFAULT 0,
  lcp real, fcp real, ttfb real, inp real, cls real
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX transactions_dedup_idx ON telemetry.transactions (project_id, event_id, ts);
CREATE INDEX transactions_project_ts_idx ON telemetry.transactions (project_id, ts DESC);
CREATE INDEX transactions_project_name_ts_idx ON telemetry.transactions (project_id, name, ts DESC);
CREATE INDEX transactions_trace_idx ON telemetry.transactions (trace_id);

CREATE TABLE telemetry.spans (
  organization_id     uuid        NOT NULL,
  project_id          uuid        NOT NULL,
  trace_id            text        NOT NULL,
  transaction_span_id text        NOT NULL,
  span_id             text        NOT NULL,
  parent_span_id      text        NOT NULL,
  ts                  timestamptz NOT NULL,
  duration_ms         real        NOT NULL,
  op                  text        NOT NULL,
  description         text,
  status              text,
  data                jsonb
) PARTITION BY RANGE (ts);
CREATE INDEX spans_trace_idx ON telemetry.spans (trace_id);

-- Distinct transaction names per project (cardinality cap; names past the cap become '<other>').
CREATE TABLE telemetry.transaction_names (
  organization_id uuid   NOT NULL,
  project_id uuid        NOT NULL,
  name       text        NOT NULL,
  first_seen timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, name)
);

-- Hourly rollup: one row per latency bucket (log scale, factor 1.1 → about 5 % relative error) for long ranges.
CREATE TABLE telemetry.transactions_1h (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  environment     text        NOT NULL,
  name            text        NOT NULL,
  op              text        NOT NULL,
  hour            timestamptz NOT NULL,
  bucket          smallint    NOT NULL,
  count           real        NOT NULL,
  errors          real        NOT NULL,
  duration_sum    double precision NOT NULL,
  PRIMARY KEY (project_id, hour, environment, name, op, bucket)
);
CREATE INDEX transactions_1h_project_name_idx ON telemetry.transactions_1h (project_id, name, hour);
`,
  },
  {
    name: '0008_process_metrics',
    sql: `
-- Runtime metrics of application processes (Node SDK), ADR 0017. Raw samples only (one per process per 30 s):
-- charts read buckets of these within RETENTION_METRICS_DAYS.
CREATE TABLE telemetry.metrics_process (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  application_id  uuid,
  environment     text        NOT NULL DEFAULT '',
  service         text        NOT NULL DEFAULT '',
  host_id         text        NOT NULL,
  pid             integer     NOT NULL,
  event_id        uuid        NOT NULL,
  ts              timestamptz NOT NULL,
  runtime         text        NOT NULL,
  runtime_version text        NOT NULL,
  release         text,
  uptime_sec      bigint,
  cpu_pct         real,
  rss             bigint,
  heap_used       bigint,
  heap_total      bigint,
  external        bigint,
  el_p50          real,
  el_p99          real,
  el_max          real,
  el_util         real,
  gc_count        integer,
  gc_pause_ms     real,
  handles         integer
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX metrics_process_dedup_idx ON telemetry.metrics_process (project_id, event_id, ts);
CREATE INDEX metrics_process_service_ts_idx ON telemetry.metrics_process (project_id, service, ts DESC);
`,
  },
  {
    name: '0009_error_event_ids',
    sql: `
-- With STORAGE_DRIVER=clickhouse, error occurrences live in ClickHouse while issues and their counters stay here
-- (ADR 0010 / 0019). Event ids are claimed in this table inside the issue transaction, so counters stay exact across
-- retries; the full rows are then written to ClickHouse.
CREATE TABLE telemetry.error_event_ids (
  organization_id uuid        NOT NULL,
  project_id      uuid        NOT NULL,
  event_id        uuid        NOT NULL,
  ts              timestamptz NOT NULL
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX error_event_ids_dedup_idx ON telemetry.error_event_ids (project_id, event_id, ts);
`,
  },
  {
    name: '0010_usage',
    sql: `
-- Usage metering (ADR 0026): accepted events per organization, project, UTC day and event type. Kept in PostgreSQL in
-- both storage profiles (small, upserted by every ingestion replica).
CREATE TABLE telemetry.usage_daily (
  organization_id uuid   NOT NULL,
  project_id      uuid   NOT NULL,
  day             date   NOT NULL,
  event_type      text   NOT NULL,
  events          bigint NOT NULL,
  PRIMARY KEY (organization_id, day, project_id, event_type)
);
`,
  },
  {
    name: '0011_issue_workflow',
    sql: `
-- Issue workflow (ADR 0043): resolve in the next release, ignore until a time or a number of events, merge issues.
ALTER TABLE telemetry.issues DROP CONSTRAINT issues_status_check;
ALTER TABLE telemetry.issues ADD CONSTRAINT issues_status_check CHECK (status IN ('unresolved', 'resolved', 'ignored', 'merged'));
ALTER TABLE telemetry.issues
  ADD COLUMN resolved_releases  text[],
  ADD COLUMN ignore_until       timestamptz,
  ADD COLUMN ignore_until_count bigint,
  ADD COLUMN merged_into        uuid REFERENCES telemetry.issues (id) ON DELETE CASCADE;
CREATE INDEX issues_merged_into_idx ON telemetry.issues (merged_into) WHERE merged_into IS NOT NULL;
`,
  },
  {
    name: '0012_app_metrics',
    sql: `
-- Application metrics from OpenTelemetry (ADR 0046): one row per data point, as received. Increments, rates and
-- percentiles are computed at query time. Daily partitions, RETENTION_METRICS_DAYS.
CREATE TABLE telemetry.app_metrics (
  organization_id uuid             NOT NULL,
  project_id      uuid             NOT NULL,
  event_id        uuid             NOT NULL,
  ts              timestamptz      NOT NULL,
  start_ts        timestamptz,
  name            text             NOT NULL,
  type            text             NOT NULL,
  temporality     text             NOT NULL DEFAULT '',
  monotonic       boolean          NOT NULL DEFAULT false,
  unit            text             NOT NULL DEFAULT '',
  service         text             NOT NULL DEFAULT '',
  environment     text             NOT NULL DEFAULT '',
  host_id         text             NOT NULL DEFAULT '',
  series          text             NOT NULL,
  attributes      jsonb            NOT NULL DEFAULT '{}',
  value           double precision,
  count           double precision,
  sum             double precision,
  min             double precision,
  max             double precision,
  bounds          jsonb,
  buckets         jsonb
) PARTITION BY RANGE (ts);
CREATE UNIQUE INDEX app_metrics_dedup_idx ON telemetry.app_metrics (project_id, event_id, series, ts);
CREATE INDEX app_metrics_name_ts_idx ON telemetry.app_metrics (project_id, name, ts);
CREATE INDEX app_metrics_series_ts_idx ON telemetry.app_metrics (project_id, series, ts);
`,
  },
  {
    name: '0013_issue_list_indexes',
    sql: `
-- The issue list filters by status and sorts by last seen, first seen or event count. Give each sort a matching index;
-- the full-text index is gone: search is now a case-insensitive substring match over the project's issues.
DROP INDEX IF EXISTS telemetry.issues_title_fts_idx;
-- Columns follow ORDER BY <key> DESC, id DESC exactly, so the keyset pages read straight from the index.
DROP INDEX IF EXISTS telemetry.issues_project_last_seen_idx;
DROP INDEX IF EXISTS telemetry.issues_project_first_seen_idx;
CREATE INDEX issues_project_last_seen_idx ON telemetry.issues (project_id, status, last_seen DESC, id DESC);
CREATE INDEX issues_project_first_seen_idx ON telemetry.issues (project_id, status, first_seen DESC, id DESC);
CREATE INDEX issues_project_times_seen_idx ON telemetry.issues (project_id, status, times_seen DESC, id DESC);
`,
  },
  {
    name: '0014_transactions_1h_application',
    sql: `
-- Performance views filter and group by application (ADR 0052): the hourly rollup keeps it in its key. "No application"
-- (keys not tied to one) is the nil UUID, since key columns cannot be NULL.
ALTER TABLE telemetry.transactions_1h ADD COLUMN application_id uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000';
ALTER TABLE telemetry.transactions_1h DROP CONSTRAINT transactions_1h_pkey;
ALTER TABLE telemetry.transactions_1h ADD PRIMARY KEY (project_id, hour, environment, name, op, application_id, bucket);
-- Recompute every hour that still has raw rows, now split by application. Older hours stay as "no application".
DELETE FROM telemetry.transactions_1h WHERE hour >= (SELECT to_timestamp(floor(extract(epoch FROM min(ts)) / 3600) * 3600) FROM telemetry.transactions);
INSERT INTO telemetry.transactions_1h (organization_id, project_id, environment, name, op, application_id, hour, bucket, count, errors, duration_sum)
SELECT organization_id, project_id, environment, name, op, coalesce(application_id, '00000000-0000-0000-0000-000000000000'::uuid),
       to_timestamp(floor(extract(epoch FROM ts) / 3600) * 3600), LEAST(250, floor(ln(duration_ms + 1) / ln(1.1)))::smallint,
       sum(sample_weight), coalesce(sum(sample_weight) FILTER (WHERE is_error), 0), sum(duration_ms * sample_weight)
FROM telemetry.transactions GROUP BY 1, 2, 3, 4, 5, 6, 7, 8;
`,
  },
];
