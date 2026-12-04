# Production-profile ingestion benchmark — 2026-12-04 09:11 UTC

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
| Fault injection | `worker-1` SIGKILLed at 900 s; restarted (2026-12-04T08:55:32.480827381Z) |

## Results
| Metric | Value |
|---|---|
| Requests | 176221 (97.7/s) |
| Events accepted (202) | 17541600 |
| Distinct events stored (ClickHouse) | 17541600 (17541600 rows before background merges) |
| Lost events | **0** |
| Dead-lettered jobs during the run | 0 |
| Throttled (429) / failed checks | 792 / 0.457 % |
| Ack latency avg / p50 / p90 | 378.7 / 9.7 / 689.4 ms |
| **Ack latency p95 / p99 / max** | **1837.0** / 7524.5 / 36627.4 ms |
| Max queue backlog (events) | 1000000 |
| Drain time after load | 34.2 s |
| ClickHouse `logs` size on disk | 551.81 MiB |

### Queue backlog over time (max per 5 min)
| Minute | Backlog (events) |
|---|---|
| 0–5 | 6800 |
| 5–10 | 38500 |
| 10–15 | 50000 |
| 15–20 | 246900 |
| 20–25 | 407700 |
| 25–30 | 1000000 |
| 30–35 | 904500 |

### Containers (docker stats every 5 s; 100 % = one core)
| Container | CPU avg | CPU max | Memory max |
|---|---|---|---|
| api-1 | 2 % | 41 % | 147 MB |
| clickhouse-1 | 77 % | 187 % | 2202 MB |
| ingestion-1 | 22 % | 66 % | 315 MB |
| ingestion-2 | 21 % | 70 % | 305 MB |
| postgres-1 | 4 % | 48 % | 89 MB |
| redis-1 | 16 % | 65 % | 663 MB |
| traefik-1 | 21 % | 55 % | 304 MB |
| worker-1 | 26 % | 90 % | 443 MB |
| worker-2 | 26 % | 83 % | 403 MB |

## Notes
- Client, proxy, application and databases share one machine; k6 competes with the stack for CPU.
- The killed worker's leased jobs become visible again after the visibility timeout and are processed by the other
  worker (at-least-once); duplicates are removed by event id (ADR 0019), so distinct stored events must equal accepted.
- Reproduce: `ENV_FILE=… BENCH_EMAIL=… BENCH_PASSWORD=… DURATION=30m RATE=100 BATCH=100 node tests/performance/run-production-benchmark.ts`
