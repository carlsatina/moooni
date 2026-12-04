# Production-profile ingestion benchmark — 2026-12-04 07:08 UTC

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
| Fault injection | `worker-1` SIGKILLed at 900 s; restarted (2026-12-04T06:51:06.715025385Z) |

## Results
| Metric | Value |
|---|---|
| Requests | 170192 (94.3/s) |
| Events accepted (202) | 16566400 |
| Distinct events stored (ClickHouse) | 16566400 (16566400 rows before background merges) |
| Lost events | **0** |
| Dead-lettered jobs during the run | 0 |
| Throttled (429) / failed checks | 3937 / 2.661 % |
| Ack latency avg / p50 / p90 | 873.9 / 49.8 / 2333.1 ms |
| **Ack latency p95 / p99 / max** | **4423.1** / 11748.9 / 53645.6 ms |
| Max queue backlog (events) | 1000000 |
| Drain time after load | 92.2 s |
| ClickHouse `logs` size on disk | 603.20 MiB |

### Containers (docker stats every 5 s; 100 % = one core)
| Container | CPU avg | CPU max | Memory max |
|---|---|---|---|
| api-1 | 3 % | 43 % | 151 MB |
| clickhouse-1 | 112 % | 234 % | 2348 MB |
| ingestion-1 | 28 % | 74 % | 326 MB |
| ingestion-2 | 27 % | 72 % | 327 MB |
| postgres-1 | 5 % | 48 % | 96 MB |
| redis-1 | 26 % | 80 % | 697 MB |
| traefik-1 | 26 % | 78 % | 347 MB |
| worker-1 | 29 % | 97 % | 332 MB |
| worker-2 | 29 % | 70 % | 319 MB |

## Notes
- Client, proxy, application and databases share one machine; k6 competes with the stack for CPU.
- The killed worker's leased jobs become visible again after the visibility timeout and are processed by the other
  worker (at-least-once); duplicates are removed by event id (ADR 0019), so distinct stored events must equal accepted.
- Reproduce: `ENV_FILE=… BENCH_EMAIL=… BENCH_PASSWORD=… DURATION=30m RATE=100 BATCH=100 node tests/performance/run-production-benchmark.ts`
