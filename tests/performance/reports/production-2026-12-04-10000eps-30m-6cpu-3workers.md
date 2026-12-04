# Production-profile ingestion benchmark — 2026-12-04 10:07 UTC

**Result: FAIL** (target: 10000 events/s sustained for 30m, P95 ack < 100 ms, zero loss across a worker crash)

## Setup
| | |
|---|---|
| Host | Apple M1 · 8 cores · 16 GB RAM · darwin 25.5.0 |
| Docker | 6 CPUs · 9.7 GB · Docker Desktop (every container of the stack shares this VM) |
| Stack | `docker-compose.production.yml`: Traefik v3.2 (TLS) → 2 × ingestion → Redis 7.4 (AOF everysec) → 3 × worker → ClickHouse 24.8; PostgreSQL 17 for metadata |
| Load | k6 (on the host, outside Docker) constant arrival: 100 req/s × 100 events = **10000 events/s** for 30m, HTTPS through Traefik |
| Event | LOG, ~400 B JSON, mixed severities/services, unique event_id |
| Durability | 202 after the batch is in Redis (AOF, fsync every second) |
| Fault injection | `worker-1` SIGKILLed at 900 s; restarted (2026-12-04T09:52:00.386089461Z) |

## Results
| Metric | Value |
|---|---|
| Requests | 137494 (76.3/s) |
| Events accepted (202) | 11358700 |
| Distinct events stored (ClickHouse) | 11406900 (11406900 rows before background merges) |
| Lost events | **0** |
| Stored without a 202 (client timed out after the event was queued) | 48200 |
| Dead-lettered jobs during the run | 0 |
| Throttled (429) / failed checks | 0 / 17.388 % |
| Ack latency avg / p50 / p90 | 2484.7 / 5.4 / 6904.3 ms |
| **Ack latency p95 / p99 / max** | **13891.6** / 38813.9 / 59994.9 ms |
| Max queue backlog (events) | 833700 |
| Drain time after load | 28.9 s |
| ClickHouse `logs` size on disk | 454.04 MiB |

### Queue backlog over time (max per 5 min)
| Minute | Backlog (events) |
|---|---|
| 0–5 | 22500 |
| 5–10 | 7600 |
| 10–15 | 206700 |
| 15–20 | 666900 |
| 20–25 | 833700 |
| 25–30 | 692500 |
| 30–35 | 406600 |

### Containers (docker stats every 5 s; 100 % = one core)
| Container | CPU avg | CPU max | Memory max |
|---|---|---|---|
| api-1 | 10 % | 82 % | 181 MB |
| clickhouse-1 | 96 % | 318 % | 1690 MB |
| ingestion-1 | 31 % | 96 % | 379 MB |
| ingestion-2 | 32 % | 112 % | 339 MB |
| postgres-1 | 10 % | 89 % | 112 MB |
| redis-1 | 19 % | 77 % | 564 MB |
| traefik-1 | 33 % | 155 % | 476 MB |
| worker-1 | 28 % | 109 % | 398 MB |
| worker-2 | 27 % | 87 % | 410 MB |
| worker-3 | 27 % | 93 % | 443 MB |

## Notes
- Client, proxy, application and databases share one machine; k6 competes with the stack for CPU.
- The killed worker's leased jobs become visible again after the visibility timeout and are processed by the other
  worker (at-least-once); duplicates are removed by event id (ADR 0019), so distinct stored events must equal accepted.
- Reproduce: `ENV_FILE=… BENCH_EMAIL=… BENCH_PASSWORD=… DURATION=30m RATE=100 BATCH=100 node tests/performance/run-production-benchmark.ts`
- Corrected after the run: the runner first printed "Lost events -48200" (stored minus accepted). 48 200 distinct events were stored whose requests k6 had abandoned at its 60 s timeout; no loss and no duplicates. The runner now reports both rows.
- Run with Docker Desktop at 6 CPUs / 10 GB and 3 workers (`WORKER_REPLICAS=3`).
