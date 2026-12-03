# Analytics dashboard benchmark — 2026-12-03 16:30 UTC

**Result: PASS** (target: P95 < 300 ms for the requests the dashboard makes, 3,000,240 page views, PG profile)

## Setup
| | |
|---|---|
| Host | Apple M1 · 8 cores · 16 GB RAM · darwin 25.5.0 |
| Node | v26.7.0 |
| Database | PostgreSQL (local, same host, default settings), 1235 MB after load |
| Data | 3,000,240 page views over 90 days (~33,336/day), 3 views/session, 200 pages, 8 referrers, 12 countries |
| Generation | 106 s (SQL) · rollups 259 s (2.88 s per day) |
| Method | Each request 20× sequentially through Fastify (`inject`: auth, validation, serialization; no network) |

## Dashboard requests (default view, no filters)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
| [7 days] summary (+ previous period) | 72 | 76 | 108 |
| [7 days] timeseries (day) | 2 | 3 | 41 |
| [7 days] breakdown path | 2 | 3 | 4 |
| [7 days] breakdown referrer | 2 | 5 | 5 |
| [7 days] breakdown browser | 2 | 2 | 2 |
| [7 days] breakdown country | 2 | 2 | 2 |
| [7 days] breakdown entry | 2 | 2 | 3 |
| [30 days] summary (+ previous period) | 69 | 72 | 74 |
| [30 days] timeseries (day) | 4 | 4 | 6 |
| [30 days] breakdown path | 7 | 7 | 7 |
| [30 days] breakdown referrer | 2 | 3 | 3 |
| [30 days] breakdown browser | 2 | 3 | 3 |
| [30 days] breakdown country | 2 | 3 | 3 |
| [30 days] breakdown entry | 6 | 7 | 7 |
| [90 days] summary (+ previous period) | 73 | 75 | 76 |
| [90 days] timeseries (day) | 8 | 12 | 12 |
| [90 days] breakdown path | 10 | 10 | 10 |
| [90 days] breakdown referrer | 6 | 7 | 8 |
| [90 days] breakdown browser | 7 | 8 | 8 |
| [90 days] breakdown country | 7 | 8 | 8 |
| [90 days] breakdown entry | 9 | 10 | 10 |

**Worst p95: 76 ms.**

## Other queries (raw events; informational)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
| [realtime] last 30 min | 1 | 2 | 7 |
| [7 days, filtered device=mobile] summary | 386 | 418 | 418 |
| [7 days, filtered country=DE] breakdown path | 106 | 138 | 139 |
| [24 hours] timeseries (hour, Asia/Manila) | 61 | 64 | 71 |
| [7 days] timeseries (day, Asia/Manila — raw, not used by the dashboard) | 1379 | 1498 | 1498 |
| [24 hours] summary (raw) | 119 | 126 | 131 |
| [7 days] funnel 3 steps | 110 | 120 | 120 |

## Notes
- Unfiltered multi-day views read daily rollups for complete days plus raw events since midnight UTC ([ADR 0009](../../../docs/adr/0009-analytics-rollups-hybrid.md)).
- Filtered views, non-UTC day buckets, funnels and journeys scan raw events: their cost grows with the range. Phase 7 (ClickHouse) targets these.
- Reproduce: `BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench_analytics PAGEVIEWS=3000000 node tests/performance/run-analytics-benchmark.ts`
