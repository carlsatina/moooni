# Analytics dashboard benchmark — 2026-12-03 16:56 UTC

**Result: FAIL** (target: P95 < 300 ms for the requests the dashboard makes, 10,000,260 page views, PG profile)

## Setup
| | |
|---|---|
| Host | Apple M1 · 8 cores · 16 GB RAM · darwin 25.5.0 |
| Node | v26.7.0 |
| Database | PostgreSQL (local, same host, default settings), 3985 MB after load |
| Data | 10,000,260 page views over 90 days (~111,114/day), 3 views/session, 200 pages, 8 referrers, 12 countries |
| Generation | 296 s (SQL) · rollups 1028 s (11.43 s per day) |
| Method | Each request 20× sequentially through Fastify (`inject`: auth, validation, serialization; no network) |

## Dashboard requests (default view, no filters)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
| [7 days] summary (+ previous period) | 298 | 308 | 374 |
| [7 days] timeseries (day) | 3 | 4 | 50 |
| [7 days] breakdown path | 3 | 4 | 5 |
| [7 days] breakdown referrer | 2 | 5 | 5 |
| [7 days] breakdown browser | 3 | 3 | 3 |
| [7 days] breakdown country | 3 | 3 | 3 |
| [7 days] breakdown entry | 4 | 5 | 5 |
| [30 days] summary (+ previous period) | 295 | 350 | 413 |
| [30 days] timeseries (day) | 7 | 32 | 37 |
| [30 days] breakdown path | 10 | 12 | 13 |
| [30 days] breakdown referrer | 4 | 6 | 8 |
| [30 days] breakdown browser | 4 | 6 | 6 |
| [30 days] breakdown country | 5 | 6 | 6 |
| [30 days] breakdown entry | 9 | 10 | 10 |
| [90 days] summary (+ previous period) | 292 | 297 | 307 |
| [90 days] timeseries (day) | 11 | 11 | 12 |
| [90 days] breakdown path | 11 | 14 | 15 |
| [90 days] breakdown referrer | 8 | 9 | 9 |
| [90 days] breakdown browser | 9 | 9 | 12 |
| [90 days] breakdown country | 9 | 9 | 9 |
| [90 days] breakdown entry | 11 | 12 | 14 |

**Worst p95: 350 ms.**

## Other queries (raw events; informational)
| Request | p50 ms | p95 ms | max ms |
|---|---|---|---|
| [realtime] last 30 min | 2 | 3 | 13 |
| [7 days, filtered device=mobile] summary | 1882 | 2639 | 2663 |
| [7 days, filtered country=DE] breakdown path | 395 | 406 | 436 |
| [24 hours] timeseries (hour, Asia/Manila) | 225 | 253 | 277 |
| [7 days] timeseries (day, Asia/Manila — raw, not used by the dashboard) | 5577 | 5729 | 6045 |
| [24 hours] summary (raw) | 469 | 471 | 493 |
| [7 days] funnel 3 steps | 1244 | 1332 | 1356 |

## Notes
- Unfiltered multi-day views read daily rollups for complete days plus raw events since midnight UTC ([ADR 0009](../../../docs/adr/0009-analytics-rollups-hybrid.md)).
- Filtered views, non-UTC day buckets, funnels and journeys scan raw events: their cost grows with the range. Phase 7 (ClickHouse) targets these.
- Reproduce: `BENCH_DATABASE_URL=postgresql://localhost:5432/moooni_bench_analytics PAGEVIEWS=10000000 node tests/performance/run-analytics-benchmark.ts`
