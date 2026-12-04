# Production-profile ingestion benchmark — 2026-12-04 11:10 UTC

**Result: FAIL** (target: 10000 events/s sustained for 10m, P95 ack < 100 ms, zero loss across a worker crash)

## Setup
| | |
|---|---|
| Host | Apple M1 · 8 cores · 16 GB RAM · darwin 25.5.0 |
| Docker | 6 CPUs · 9.7 GB · Docker Desktop (every container of the stack shares this VM) |
| Stack | `docker-compose.production.yml`: Traefik v3.2 (TLS) → 2 × ingestion → Redis 7.4 (AOF everysec) → 3 × worker → ClickHouse 24.8; PostgreSQL 17 for metadata |
| Load | k6 (on the host, outside Docker) constant arrival: 100 req/s × 100 events = **10000 events/s** for 10m, HTTPS through Traefik |
| Event | LOG, ~400 B JSON, mixed severities/services, unique event_id |
| Durability | 202 after the batch is in Redis (AOF, fsync every second) |
| Fault injection | `worker-1` SIGKILLed at 300 s; restarted (2026-12-04T11:05:30.512987126Z) |

## Results
| Metric | Value |
|---|---|
| Requests | 27514 (45.1/s) |
| Events accepted (202) | 1199800 |
| Distinct events stored (ClickHouse) | 1278000 (1278000 rows before background merges) |
| Lost events | **0** |
| Stored without a 202 (client timed out after the event was queued) | 78200 |
| Dead-lettered jobs during the run | 0 |
| Throttled (429) / failed checks | 0 / 56.393 % |
| Ack latency avg / p50 / p90 | 12353.5 / 5125.2 / 38968.0 ms |
| **Ack latency p95 / p99 / max** | **47876.7** / 58280.7 / 60000.4 ms |
| Max queue backlog (events) | 234700 |
| Drain time after load | 35.1 s |
| ClickHouse `logs` size on disk | 494.11 MiB |

### Queue backlog over time (max per 5 min)
| Minute | Backlog (events) |
|---|---|
| 0–5 | 176400 |
| 5–10 | 234700 |
| 10–15 | 155800 |

### Containers (docker stats every 5 s; 100 % = one core)
| Container | CPU avg | CPU max | Memory max |
|---|---|---|---|
| api-1 | 15 % | 65 % | 146 MB |
| clickhouse-1 | 141 % | 397 % | 1342 MB |
| ingestion-1 | 51 % | 114 % | 411 MB |
| ingestion-2 | 51 % | 92 % | 336 MB |
| postgres-1 | 18 % | 68 % | 117 MB |
| redis-1 | 23 % | 57 % | 190 MB |
| traefik-1 | 50 % | 167 % | 425 MB |
| worker-1 | 47 % | 100 % | 359 MB |
| worker-2 | 46 % | 101 % | 345 MB |
| worker-3 | 38 % | 124 % | 402 MB |

## Notes
- Client, proxy, application and databases share one machine; k6 competes with the stack for CPU.
- The killed worker's leased jobs become visible again after the visibility timeout and are processed by the other
  worker (at-least-once); duplicates are removed by event id (ADR 0019), so distinct stored events must equal accepted.
- Reproduce: `ENV_FILE=… BENCH_EMAIL=… BENCH_PASSWORD=… DURATION=10m RATE=100 BATCH=100 node tests/performance/run-production-benchmark.ts`
- Diagnostic run (run 9): started with ~176 000 events still queued from the previous run, so workers and ClickHouse were already draining. The new ingestion metrics showed event-loop delay p99 of 1.3–3.4 s (CPU starvation) while Redis calls stayed at ~3 ms server-side. Three 2-minute runs started from a drained queue right after all passed (P95 21–65 ms, 0 failed checks), see PROGRESS.md.
