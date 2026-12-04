# Production-profile ingestion benchmark — 2026-12-04 08:37 UTC

**Result: FAIL** (target: 10000 events/s sustained for 30m, P95 ack < 100 ms, zero loss across a worker crash)

## Setup
| | |
|---|---|
| Host | Apple M1 · 8 cores · 16 GB RAM · darwin 25.5.0 |
| Docker | 4 CPUs · 7.7 GB · Docker Desktop (every container of the stack shares this VM) |
| Stack | `docker-compose.production.yml`: Traefik v3.2 (TLS) → 2 × ingestion → Redis 7.4 (AOF everysec) → 2 × worker → ClickHouse 24.8; PostgreSQL 17 for metadata |
| Load | k6 (on the host, outside Docker) constant arrival: 100 req/s × 100 events = **10000 events/s** for 30m, HTTPS through Traefik |
| Event | LOG, ~400 B JSON, mixed severities/services, unique event_id |
| Durability | 202 after the batch is in Redis (AOF, fsync every second) |
| Fault injection | `worker-1` SIGKILLed at 900 s; restarted (2026-12-04T08:22:08.787896843Z) |

## Results
| Metric | Value |
|---|---|
| Requests | 175911 (97.7/s) |
| Events accepted (202) | 17504400 |
| Distinct events stored (ClickHouse) | 17504400 (17504400 rows before background merges) |
| Lost events | **0** |
| Dead-lettered jobs during the run | 0 |
| Throttled (429) / failed checks | 0 / 0.493 % |
| Ack latency avg / p50 / p90 | 604.2 / 23.1 / 1663.8 ms |
| **Ack latency p95 / p99 / max** | **3265.5** / 9635.8 / 28133.5 ms |
| Max queue backlog (events) | 904100 |
| Drain time after load | 4.5 s |
| ClickHouse `logs` size on disk | 550.36 MiB |

### Queue backlog over time (max per 5 min)
| Minute | Backlog (events) |
|---|---|
| 0–5 | 268300 |
| 5–10 | 104500 |
| 10–15 | 386900 |
| 15–20 | 904100 |
| 20–25 | 246300 |
| 25–30 | 260400 |
| 30–35 | 0 |

### Containers (docker stats every 5 s; 100 % = one core)
| Container | CPU avg | CPU max | Memory max |
|---|---|---|---|
| api-1 | 3 % | 45 % | 139 MB |
| clickhouse-1 | 77 % | 199 % | 2091 MB |
| ingestion-1 | 25 % | 67 % | 373 MB |
| ingestion-2 | 25 % | 68 % | 390 MB |
| postgres-1 | 5 % | 40 % | 92 MB |
| redis-1 | 23 % | 82 % | 660 MB |
| traefik-1 | 24 % | 69 % | 327 MB |
| worker-1 | 29 % | 72 % | 440 MB |
| worker-2 | 29 % | 87 % | 477 MB |

## Notes
- Client, proxy, application and databases share one machine; k6 competes with the stack for CPU.
- The killed worker's leased jobs become visible again after the visibility timeout and are processed by the other
  worker (at-least-once); duplicates are removed by event id (ADR 0019), so distinct stored events must equal accepted.
- Reproduce: `ENV_FILE=… BENCH_EMAIL=… BENCH_PASSWORD=… DURATION=30m RATE=100 BATCH=100 node tests/performance/run-production-benchmark.ts`
