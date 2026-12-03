import type { SqlMigration } from '@moooni/shared';

export const QUEUE_MIGRATIONS: SqlMigration[] = [
  {
    name: '0001_queue',
    sql: `
CREATE SCHEMA IF NOT EXISTS ingest;
CREATE TABLE ingest.queue (
  id           bigserial PRIMARY KEY,
  kind         text        NOT NULL,
  lane         smallint    NOT NULL,
  event_count  integer     NOT NULL,
  payload      json        NOT NULL,
  attempts     integer     NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  enqueued_at  timestamptz NOT NULL DEFAULT now(),
  last_error   text
);
CREATE INDEX queue_lease_idx ON ingest.queue (lane, id);
CREATE INDEX queue_available_idx ON ingest.queue (available_at);
-- Hot, high-churn table: keep autovacuum aggressive.
ALTER TABLE ingest.queue SET (autovacuum_vacuum_scale_factor = 0.01, autovacuum_vacuum_threshold = 1000, fillfactor = 90);

CREATE TABLE ingest.dead_letter (
  id           bigint      PRIMARY KEY,
  kind         text        NOT NULL,
  lane         smallint    NOT NULL,
  event_count  integer     NOT NULL,
  payload      json        NOT NULL,
  attempts     integer     NOT NULL,
  enqueued_at  timestamptz NOT NULL,
  failed_at    timestamptz NOT NULL DEFAULT now(),
  last_error   text
);
`,
  },
];
