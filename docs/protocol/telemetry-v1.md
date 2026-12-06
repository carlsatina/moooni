# Telemetry protocol v1

How SDKs, agents and custom clients send telemetry to Moooni. Contracts live in
`packages/telemetry-schema` (TypeBox) and are the source of truth for this document.

## Endpoints

| Endpoint | Accepts |
|---|---|
| `POST /api/v1/ingest/events` | any event type the key may send |
| `POST /api/v1/ingest/logs` | `LOG` |
| `POST /api/v1/ingest/analytics` | `PAGE_VIEW`, `CUSTOM_EVENT` |
| `POST /api/v1/ingest/errors` | `ERROR` |
| `POST /api/v1/ingest/metrics` | `METRIC` (infrastructure agent) |
| `POST /api/v1/ingest/heartbeat` | `HEARTBEAT` (infrastructure agent) |
| `POST /api/v1/ingest/traces` | `TRANSACTION` |

Types without storage (`SESSION`, `SPAN`) are rejected **per event** with `event_type_not_supported_yet`.

## Authentication

- `Authorization: Bearer <key>` (preferred) or `X-Moooni-Key: <key>`.
- Browser keys only: `?key=<key>` query parameter, for `navigator.sendBeacon`, which cannot set headers.
- The organization, project and application are **derived from the key**. A `project_id` in the payload is ignored.

| Key type | Prefix | May send |
|---|---|---|
| `BROWSER_INGEST` | `mk_pub_` | LOG, ERROR, PAGE_VIEW, CUSTOM_EVENT, SESSION, TRANSACTION, SPAN |
| `SERVER_INGEST` | `mk_srv_` | LOG, ERROR, CUSTOM_EVENT, METRIC, TRANSACTION, SPAN, DEPLOYMENT, HEARTBEAT |
| `AGENT` | `mk_agt_` | LOG, METRIC, HEARTBEAT |

Browser keys can be limited to a set of `Origin`s. They can never read data or change configuration.

## Request

```http
POST /api/v1/ingest/logs
Content-Type: application/json          (text/plain is accepted for sendBeacon)
Content-Encoding: gzip                  (optional)
Authorization: Bearer mk_srv_...

{
  "sdk": { "name": "moooni-node", "version": "0.1.0" },
  "events": [
    {
      "schema_version": 1,
      "event_id": "0190e4c3-6a8b-7c2d-9e1f-0a1b2c3d4e5f",
      "event_type": "LOG",
      "timestamp": "2026-12-03T14:30:00.123Z",
      "severity": "ERROR",
      "service": "checkout",
      "environment": "production",
      "release": "1.4.2",
      "application_id": "…uuid…",
      "host_id": "web-1",
      "container_id": "…",
      "session_id": "…",
      "request_id": "req-123",
      "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
      "span_id": "00f067aa0ba902b7",
      "attributes": { "orderId": "A-1", "durationMs": 125 },
      "data": { "message": "Payment failed", "logger": "payments" }
    }
  ]
}
```

### Analytics `data`

`PAGE_VIEW`:

| Field | Required | Notes |
|---|---|---|
| `url` | yes | Full page URL (≤ 2048). Only the path and UTM parameters (`utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, or `ref` as a source) are kept; the rest of the query string is dropped. |
| `path` | no | Route to record instead of the URL path (e.g. for hash routing). |
| `title` | no | ≤ 512 |
| `referrer` | no | Full referrer URL; only its domain is stored, and same-site referrers are ignored. |
| `screen` | no | `"1920x1080"` |
| `language` | no | BCP 47, e.g. `en-US` |

`CUSTOM_EVENT`: `name` (required, ≤ 200), `path`, `properties` (flat object, bounded like `attributes`).

`session_id` should be set by the client (the browser SDK uses a per-tab id that rotates after 30 minutes of inactivity).

The server adds, from the request: a cookie-free `visitor_hash` (SHA-256 of a daily-rotating secret salt, project, application,
IP and user agent; [ADR 0006](../adr/0006-cookie-free-analytics.md)), browser/OS/device family, and the country when a local
GeoIP database is configured. **The IP address is never stored.** Analytics events are rejected per event with:

| Reason | Meaning |
|---|---|
| `bot_filtered` | The user agent is a known crawler, headless browser or monitoring bot (or missing). |
| `excluded_internal_traffic` | The client IP matches the application's `excludedIps` (IPs or CIDR ranges). |

### Error `data`

`ERROR` events are grouped into issues on the server ([ADR 0010](../adr/0010-error-issues.md)).

| Field | Required | Notes |
|---|---|---|
| `exceptions` | yes | 1–5 entries, outermost first (then its `cause` chain). Each: `type` (≤ 256), `value` (message, ≤ 8 KiB), `stacktrace.frames` (≤ 100, **oldest call first**), `mechanism { type, handled }` |
| `fingerprint` | no | Array of strings that replaces the grouping key. `{{default}}` inserts the server's own key. |
| `breadcrumbs` | no | ≤ 100 × `{ timestamp, category, level?, message?, data? }` |
| `request` | no | `{ method, url, route, status_code }` — `url` without credentials; sensitive query parameters are filtered |
| `user_id` | no | Opaque id only (no e-mail or name). Counted as distinct users per issue. |
| `level` | no | `warning`, `error` (default), `fatal` |
| `tags` | no | Flat key/value, bounded like `attributes` |

Frame fields: `filename`, `abs_path`, `module`, `function`, `lineno`, `colno`, `in_app`, `context_line`,
`pre_context[]`, `post_context[]`. Grouping uses exception type + up to 10 **in-app** frames (module/filename,
function, `context_line`; line numbers are ignored), so sending `in_app` and `context_line` makes grouping stable
across releases. Without frames, the normalized message is used.

The server scrubs again before storage: keys that look sensitive (password, secret, token, auth, cookie, card, …) become
`[Filtered]` in `attributes`, `tags` and breadcrumb `data`; sensitive URL query parameters, `Bearer`/`Basic` credentials,
Moooni keys and URL user-info are filtered in messages and URLs. **Send `timestamp`** with every error: deduplication of a
retried event relies on the same `(event_id, timestamp)`.

### Infrastructure `data` (METRIC, HEARTBEAT)

Sent by the Go agent (`agents/infrastructure-go`) with an `AGENT` key; storage in [ADR 0013](../adr/0013-infrastructure-metrics-storage.md).
Both types **require `host_id`** (the agent uses `/etc/machine-id`), which identifies the server within the project.

`METRIC` with `data.kind = "host"`: `cpu { usage_pct, user_pct, system_pct, iowait_pct, steal_pct, cores }`,
`load { l1, l5, l15 }`, `mem { total, used, available, used_pct, swap_total, swap_used }` (bytes),
`disks[] { mount, device, fstype, total, used, used_pct, inodes_used_pct }`,
`disk_io[] { device, read_bps, write_bps, read_iops, write_iops }`, `net[] { iface, rx_bps, tx_bps, rx_errors, tx_errors }`,
`temps[] { sensor, celsius }`, `processes`, `uptime_sec`. `cpu`, `load`, `mem` and `temps` are optional (the first
sample after start has no rates); arrays hold at most 64 entries.

`METRIC` with `data.kind = "containers"`: `docker_version`, `containers[]` (≤ 500) with `id`, `name`, `image`, `state`,
`health?`, `restarts`, `started_at?`, `compose_project?`, `compose_service?`, `cpu_pct` (100 = one core), `mem_used`,
`mem_limit`, `mem_pct`, `net_rx_bps`, `net_tx_bps`, `blk_read_bps`, `blk_write_bps`, and for exited or dead containers the
last run's outcome: `exit_code?` (integer), `oom_killed?` (boolean), `finished_at?` (RFC 3339; agent 0.1.2+, optional so
older agents stay valid).

`METRIC` with `data.kind = "process"` (Node SDK, `SERVER_INGEST` key; [ADR 0017](../adr/0017-application-process-metrics.md)):
`runtime`, `runtime_version`, `pid`, `uptime_sec`, `cpu_pct` (share of one core over the interval), `rss`,
`heap_used`, `heap_total`, `external?` (bytes), `event_loop? { p50_ms, p99_ms, max_ms, utilization (0–1) }`,
`gc? { count, pause_ms }` (since the previous sample), `active_handles?`. The envelope `service` names the
application; these samples never register a server.

`METRIC` with `data.kind = "otel"` (OpenTelemetry metrics, produced by the OTLP receiver; [ADR 0046](../adr/0046-opentelemetry-metrics.md)):
`name`, `unit`, `type` (`gauge` | `sum` | `histogram`), `temporality?` (`delta` | `cumulative`), `monotonic?`, and
`points[]` (1–1000) with `t` and `start?` (epoch ms), `attrs` (≤ 32 string values), and `value` (gauge, sum) or
`count`, `sum?`, `min?`, `max?`, `bounds?[]` (≤ 200 upper bounds), `buckets?[]` (one more count than bounds). `host_id`
is optional for this kind; these samples never register a server. Each event counts once towards quotas whatever its
number of points; the OTLP receiver makes one event per metric and resource per 1000 points.

`HEARTBEAT`: `agent_version`, `interval_sec`, `heartbeat_sec?`, `inventory { hostname, os, platform, platform_version,
kernel, arch, cpu_model, cores, mem_total, boot_time (epoch s), virtualization? }`, `docker? { enabled, available }`,
`buffer? { batches, bytes, dropped }`. The newest heartbeat per host updates the server's inventory; an older one
(replayed after an outage) does not.

### Transaction `data` (TRANSACTION)

One event per **trace segment**: the work one service did for one request, page load, navigation or job, with its
spans inline. Design in [ADR 0016](../adr/0016-transactions-and-traces.md).

- Envelope `trace_id` (32 lowercase hex) and `span_id` (16 hex, the segment's own span) are **required**
  (`trace_ids_required`). The envelope `timestamp` is the segment's start.
- `name` (≤ 512; route template such as `GET /orders/:id`, or a page path; ids and query strings are folded
  server-side), `op` (`http.server`, `pageload`, `navigation`, `job`, …), `duration_ms`, `status` (`ok`, `error`,
  `cancelled`, …), `parent_span_id?` (the caller's span, from the incoming `traceparent`), `sample_rate?` (0–1; counts
  are weighted by `1 / sample_rate`), `http? { method, status_code, url }` (query removed),
  `measurements? { lcp, fcp, ttfb, inp, cls }` (browser page loads, ms except CLS).
- `spans[]` (≤ 1000): `span_id`, `parent_span_id`, `op` (`http.client`, `db.query`, `resource.script`, …),
  `description?` (≤ 2048; HTTP descriptions lose their query string), `start_offset_ms` (from the segment start),
  `duration_ms`, `status?`, `data?` (flat string / number / boolean values).
- Propagation: SDKs send `traceparent: 00-<trace_id>-<span id of the outgoing call>-<01 sampled | 00>` to downstream
  services, which continue the trace and follow the sampling flag.

### Envelope fields
| Field | Required | Notes |
|---|---|---|
| `event_type` | yes | one of LOG, ERROR, PAGE_VIEW, CUSTOM_EVENT, SESSION, METRIC, TRANSACTION, SPAN, HEARTBEAT, UPTIME, DEPLOYMENT, ALERT, INCIDENT |
| `event_id` | recommended | UUID (v7 preferred). **Set it** so retries are deduplicated; if missing the server assigns one, and a retried copy is then stored twice. |
| `timestamp` | no | ISO-8601. Defaults to receive time. More than 5 minutes in the future → clamped to receive time. Older than 7 days → rejected. |
| `severity` | no | TRACE, DEBUG, INFO, WARN, ERROR, FATAL (LOG defaults to INFO) |
| `application_id` | no | must belong to the key's project; a key bound to an application overrides it |
| `schema_version` | no | 1 (versions above 1 are rejected by this server) |
| `attributes` | no | flat key/value. Max 64 keys, keys ≤ 128 chars, string values ≤ 2048 chars; nested values are stored as JSON strings |
| `data` | per type | LOG: `{ message (required, ≤ 32 KiB, longer is truncated), logger? }`; ERROR and analytics: see above |
| `host_id`, `container_id` | METRIC/HEARTBEAT: `host_id` required (not for METRIC `kind = "otel"`) | host and container the event comes from |
| `request_id`, `trace_id`, `span_id` | no | Correlate logs, errors and (later) traces; `trace_id` is the W3C trace id |

Unknown fields are ignored (forward compatibility).

## Limits
| Limit | Value |
|---|---|
| Events per request | 1–1000 |
| Body size (as sent) | 1 MiB |
| Body size after gzip decompression | 5 MiB |
| Rate | per key, events/second (default 1000, burst 2×) |

## Responses
| Status | Meaning | Client action |
|---|---|---|
| `202` | `{ "accepted": n, "rejected": [{ "index", "reason", "retryable"? }] }` | Drop rejected events, except ones with `retryable: true` (overload): retry those after `Retry-After`. |
| `400` | malformed JSON / batch shape | fix the client; do not retry |
| `401` | missing, unknown, expired or revoked key | stop sending; do not retry |
| `403` | origin not allowed for browser key; `ORG_SUSPENDED` (organization suspended by the platform administrator) | do not retry |
| `413` | payload too large | split the batch |
| `415` | unsupported `Content-Encoding` | send identity or gzip |
| `429` | `RATE_LIMITED` (key rate limit), `QUOTA_EXCEEDED` (organization monthly quota used up; `Retry-After` ≤ 1 h), or queue full; `Retry-After` seconds | back off (exponential + jitter, honour `Retry-After`) |
| `5xx` | server problem | retry with backoff |

## Delivery semantics
- A `202` means the batch was **committed to the durable ingest queue**. Storage happens asynchronously in workers.
- Delivery is **at-least-once**. Storage is idempotent per `(project, event_id, timestamp)`, so retrying with the same `event_id` is safe.
- Under overload, high-priority types (ERROR, UPTIME, HEARTBEAT, DEPLOYMENT, ALERT, INCIDENT) get 20% more queue headroom than the rest.

## OpenTelemetry (OTLP/HTTP)

Applications instrumented with OpenTelemetry can send logs, traces and metrics directly ([ADR 0025](../adr/0025-otlp-http-ingestion.md), metrics [ADR 0046](../adr/0046-opentelemetry-metrics.md)):

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://moooni.example.com/api/v1/ingest/otlp
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20mk_srv_…
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf   # or http/json
OTEL_METRICS_EXPORTER=otlp
```

- `POST /api/v1/ingest/otlp/v1/logs` → LOG events; `POST /api/v1/ingest/otlp/v1/traces` → TRANSACTION events with inline
  spans (an entry span — server, consumer or root — per service segment); `POST /api/v1/ingest/otlp/v1/metrics` →
  METRIC events of kind `otel` (gauges, sums, histograms and exponential histograms; summaries are rejected through
  `partialSuccess.rejectedDataPoints`; data points older than 7 days or more than 5 minutes ahead are rejected).
- Protobuf or JSON, optionally gzip; same body limits as above; at most 10 000 resulting events per request.
- Success is `200` (with `partialSuccess` when some items were rejected: invalid ids, event types the key may not send,
  over 1000 spans per transaction). `429`/`503` carry `Retry-After`; retries are deduplicated (event ids are derived
  from the OTLP data).
- Recorded exceptions become ERROR events ([ADR 0041](../adr/0041-otlp-exceptions-as-errors.md)): span events named
  `exception` and log records of severity WARN or higher with `exception.type` / `exception.message`;
  `exception.stacktrace` is parsed into frames (.NET, JVM, Python, Go, JavaScript, Ruby, PHP). The same exception
  recorded on a span and logged in that span counts once. See the [OpenTelemetry guide](../guides/opentelemetry.md).
- Collector: use the `otlphttp` exporter with `endpoint: https://moooni.example.com/api/v1/ingest/otlp` and the
  `authorization` header.
