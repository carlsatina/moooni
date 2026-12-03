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
];
