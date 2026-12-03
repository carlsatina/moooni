# @arshii/monitor-node

Moooni's Node.js SDK: errors (grouped into issues), structured logs, and per-request context
(request id, W3C trace id) for Express, Fastify and pino. Node 20+, no runtime dependencies.

```ts
import Monitor from '@arshii/monitor-node';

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

## Options
| Option | Default | |
|---|---|---|
| `endpoint`, `apiKey` | — | required |
| `service`, `environment`, `release`, `applicationId`, `hostId` | `hostId` = `os.hostname()` | attached to every event |
| `captureUnhandled` / `exitOnFatal` | `true` / `true` | process-level handlers |
| `contextLines` | `true` | read source lines for in-app frames |
| `minLogSeverity` | `INFO` | |
| `flushInterval` / `maxBatchSize` / `maxQueueSize` | `2000` ms / `100` / `5000` | batching (gzip, retry with backoff + jitter, `Retry-After`) |
| `ignoreErrors`, `beforeSend`, `debug` | | |
