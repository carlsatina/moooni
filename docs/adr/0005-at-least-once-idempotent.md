# 0005 — At-least-once delivery with idempotent writes
Status: Accepted (2026-12-03)

**Decision.** Every event carries `event_id` (UUIDv7; server assigns if absent). SDKs/agent retry until 2xx. Writers dedupe: PG `ON CONFLICT DO NOTHING`; ClickHouse `ReplacingMergeTree`/insert dedup tokens. Issue counters are updated from deduplicated inserts only.
**Consequences.** We never claim exactly-once. Duplicate-delivery tests are part of the suite.
