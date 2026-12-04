# Production-profile ingestion benchmark — 2026-12-04 07:46 UTC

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
| Fault injection | `worker-1` SIGKILLed at 900 s; restarted (2026-12-04T07:31:17.727581167Z) |

## Results
| Metric | Value |
|---|---|
| Requests | 135479 (75.0/s) |
| Events accepted (202) | 8096400 |
| Distinct events stored (ClickHouse) | 8096400 (8096400 rows before background merges) |
| Lost events | **0** |
| Dead-lettered jobs during the run | 0 |
| Throttled (429) / failed checks | 51423 / 40.239 % |
| Ack latency avg / p50 / p90 | 3268.8 / 1632.0 / 7327.5 ms |
| **Ack latency p95 / p99 / max** | **11303.0** / 30966.2 / 53742.2 ms |
| Max queue backlog (events) | 1000000 |
| Drain time after load | 45.0 s |
| ClickHouse `logs` size on disk | 254.19 MiB |

### Queue backlog over time (max per 5 min)
| Minute | Backlog (events) |
|---|---|
| 0–5 | 1000000 |
| 5–10 | 1000000 |
| 10–15 | 1000000 |
| 15–20 | 1000000 |
| 20–25 | 1000000 |
| 25–30 | 1000000 |
| 30–35 | 954200 |

### Containers (docker stats every 5 s; 100 % = one core)
| Container | CPU avg | CPU max | Memory max |
|---|---|---|---|
| api-1 | 5 % | 50 % | 146 MB |
| clickhouse-1 | 82 % | 166 % | 2336 MB |
| ingestion-1 | 36 % | 68 % | 424 MB |
| ingestion-2 | 35 % | 88 % | 336 MB |
| postgres-1 | 9 % | 45 % | 93 MB |
| redis-1 | 35 % | 82 % | 727 MB |
| traefik-1 | 29 % | 90 % | 347 MB |
| worker-1 | 27 % | 75 % | 351 MB |
| worker-2 | 27 % | 66 % | 363 MB |

## Notes
- Client, proxy, application and databases share one machine; k6 competes with the stack for CPU.
- The killed worker's leased jobs become visible again after the visibility timeout and are processed by the other
  worker (at-least-once); duplicates are removed by event id (ADR 0019), so distinct stored events must equal accepted.
- Reproduce: `ENV_FILE=… BENCH_EMAIL=… BENCH_PASSWORD=… DURATION=30m RATE=100 BATCH=100 node tests/performance/run-production-benchmark.ts`
