# Analytics dashboard benchmark — 2026-12-03 17:00 UTC

**Result: PASS** (target: P95 < 300 ms for the requests the dashboard makes, 10,000,260 page views, PG profile)

## Setup
| | |
|---|---|
| Host | Apple M1 · 8 cores · 16 GB RAM · darwin 25.5.0 |
| Node | v26.7.0 |
| Database | PostgreSQL (local, same host, default settings), 3985 MB after load |
| Data | 10,000,260 page views over 90 days (~111,114/day), 3 views/session, 200 pages, 8 referrers, 12 countries |
| Generation | dataset reused from the previous run (`REUSE=1`); see that report for generation/rollup times |
| Method | Each request 20× sequentially through Fastify (`inject`: auth, validation, serialization; no network) |

## Dashboard requests (default view, no filters)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
| [7 days] summary (+ previous period) | 45 | 56 | 81 |
| [7 days] timeseries (day) | 3 | 4 | 11 |
| [7 days] breakdown path | 2 | 4 | 6 |
| [7 days] breakdown referrer | 2 | 2 | 2 |
| [7 days] breakdown browser | 2 | 2 | 2 |
| [7 days] breakdown country | 2 | 2 | 2 |
| [7 days] breakdown entry | 3 | 3 | 4 |
| [30 days] summary (+ previous period) | 44 | 47 | 61 |
| [30 days] timeseries (day) | 4 | 5 | 6 |
| [30 days] breakdown path | 6 | 7 | 20 |
| [30 days] breakdown referrer | 2 | 3 | 3 |
| [30 days] breakdown browser | 2 | 3 | 4 |
| [30 days] breakdown country | 2 | 2 | 3 |
| [30 days] breakdown entry | 6 | 6 | 7 |
| [90 days] summary (+ previous period) | 48 | 49 | 56 |
| [90 days] timeseries (day) | 8 | 9 | 10 |
| [90 days] breakdown path | 10 | 10 | 10 |
| [90 days] breakdown referrer | 6 | 7 | 7 |
| [90 days] breakdown browser | 7 | 7 | 8 |
| [90 days] breakdown country | 7 | 8 | 9 |
| [90 days] breakdown entry | 10 | 10 | 13 |

**Worst p95: 56 ms.**

## Other queries (raw events; informational)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
| [realtime] last 30 min | 1 | 2 | 8 |
| [7 days, filtered device=mobile] summary | 549 | 892 | 1008 |
| [7 days, filtered country=DE] breakdown path | 321 | 322 | 323 |
| [24 hours] timeseries (hour, Asia/Manila) | 202 | 222 | 251 |
| [7 days] timeseries (day, Asia/Manila — raw, not used by the dashboard) | 5599 | 5905 | 6406 |
| [24 hours] summary (raw) | 76 | 80 | 112 |
| [7 days] funnel 3 steps | 1244 | 1260 | 1263 |

## Notes
- Unfiltered multi-day views read daily rollups for complete days plus raw events since midnight UTC ([ADR 0009](../../../docs/adr/0009-analytics-rollups-hybrid.md)).
- Filtered views, non-UTC day buckets, funnels and journeys scan raw events: their cost grows with the range. Phase 7 (ClickHouse) targets these.
- Reproduce: `BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench_analytics PAGEVIEWS=10000000 node tests/performance/run-analytics-benchmark.ts`
