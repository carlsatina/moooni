# @moooni/node

Moooni's Node.js SDK: errors (grouped into issues), structured logs, per-request context
(request id, W3C trace id), traces and metrics, for Express, Fastify and pino. Node 20+, no runtime dependencies.

```ts
import Monitor from '@moooni/node';

Monitor.init({
  endpoint: 'https://monitor.example.com',
  apiKey: process.env.MOOONI_KEY!,      // a Server ingestion key (mk_srv_…)
  service: 'checkout-api',
  environment: 'production',
  release: process.env.GIT_SHA,
});
```

## Express
```ts
app.use(Monitor.expressRequestHandler());   // first
// …routes…
app.use(Monitor.expressErrorHandler());     // after routes, before your own error handler
```

## Fastify
```ts
await app.register(Monitor.fastify());
```

## Logs
```ts
Monitor.info('order created', { orderId: 'A-1', amount: 500 });
Monitor.error('payment failed', { gateway: 'stripe' });

// pino: keep stdout and also send to Moooni
const logger = pino({}, pino.multistream([{ stream: process.stdout }, { stream: Monitor.pinoStream() }]));
```
Inside a request, logs and errors automatically carry the request id and trace id, so the dashboard links an
error to the logs of the same request ("related logs").

## Errors
Uncaught exceptions and unhandled rejections are reported automatically; Node's default behaviour (print and
exit with code 1) is kept after the report is flushed (`exitOnFatal: false` to opt out).

```ts
try { … } catch (err) { Monitor.captureException(err, { tags: { gateway: 'stripe' } }); }
Monitor.captureMessage('cache disabled', 'warning');
Monitor.setUser(user.id);                 // opaque id only — never an e-mail or name
Monitor.addBreadcrumb('db', 'SELECT orders');
Monitor.withScope(() => runJob(job), { requestId: job.id });   // jobs and queue consumers
await Monitor.flush();                    // e.g. before a serverless function returns
```

In-app frames (outside `node_modules`) include the source lines around the error, which improves grouping and the
stack trace view. Keys that look sensitive (password, token, auth, cookie, card…) are replaced with `[Filtered]` in
attributes and tags; the server scrubs again.

## Performance (tracing)
Set `tracesSampleRate` (0–1, default 0 = off). Requests handled by the Express / Fastify integrations become
transactions named by their route template (`GET /orders/:id`); outgoing `fetch` and `http(s)` calls are recorded
as spans and carry a W3C `traceparent` header, so downstream services that use Moooni join the same trace. An
incoming `traceparent` continues the caller's trace and follows its sampling decision.

```ts
import pg from 'pg';
Monitor.instrumentPg(pg);                                  // db.query spans (query text, never values)
await Monitor.startSpan('function', 'price calculation', () => price(cart));
await Monitor.startTransaction('send-invoices', 'job', () => sendInvoices());   // jobs and consumers
queue.publish({ ...msg, traceparent: Monitor.traceparent() });                 // hand the trace to a consumer
// consumer: Monitor.startTransaction('process-order', 'queue.process', () => handle(msg), msg.traceparent)
```

`tracePropagation: false` stops adding the header to outgoing requests.

## Metrics
Counters, histograms and gauges for your own numbers, shown on the **Metrics** page (rates, increases, percentiles,
grouped and filtered by attribute). Instruments can be created at module load, before `init()`.

```ts
const sales = Monitor.counter('sales.completed', { unit: '{sale}' });
const checkout = Monitor.histogram('checkout.duration', { unit: 'ms' });   // boundaries: [...] to change the buckets
const openRegisters = Monitor.gauge('registers.open');

sales.add(1, { payment_method: 'cash', channel: 'pos' });
checkout.record(Date.now() - startedAt, { result: 'ok' });
openRegisters.set(3);
```

Values are aggregated in memory and sent every `metricsInterval` (default 60 s) and on `flush()` / `close()`.
Counters and histograms are sent as deltas; gauges send their last value every interval. Keep attribute values to a
small set (payment method, status, route): ids, e-mails or URLs make one series each, and more than 1000 combinations
per metric in an interval are dropped. Calls never throw; with `debug: true` bad input is reported once.

## Options
| Option | Default | |
|---|---|---|
| `endpoint`, `apiKey` | — | required |
| `service`, `environment`, `release`, `applicationId`, `hostId` | `hostId` = `os.hostname()` | attached to every event |
| `captureUnhandled` / `exitOnFatal` | `true` / `true` | process-level handlers |
| `contextLines` | `true` | read source lines for in-app frames |
| `minLogSeverity` | `INFO` | |
| `flushInterval` / `maxBatchSize` / `maxQueueSize` | `2000` ms / `100` / `5000` | batching (gzip, retry with backoff + jitter, `Retry-After`) |
| `tracesSampleRate` / `tracePropagation` | `0` / `true` | performance monitoring; `traceparent` on outgoing calls |
| `processMetrics` / `processMetricsInterval` | `true` / `30000` ms | CPU, memory, event-loop delay and utilization, GC pauses of this process (Performance → Node.js runtime) |
| `metrics` / `metricsInterval` | `true` / `60000` ms | application metrics from `counter()`, `histogram()`, `gauge()` (Metrics page) |
| `ignoreErrors`, `beforeSend`, `debug` | | |
