import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { OTLPTraceExporter as ProtoTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPLogExporter as ProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { SEVERITY_LEVEL } from '@moooni/telemetry-schema';
import { call, createCtx, createKey, createProject, drain, setupAdmin, telemetryRows, type Ctx, type Session } from './helpers.ts';

/** OTLP/HTTP receiver (ADR 0025), exercised with the official OpenTelemetry JS SDK exporters. */
let ctx: Ctx;
let base: string;
let s: Session;
let project: string;
let token: string;

beforeAll(async () => {
  ctx = await createCtx();
  base = `${await ctx.app.listen({ port: 0, host: '127.0.0.1' })}/api/v1/ingest/otlp`;
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  token = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 50_000 })).token;
});

const headers = () => ({ authorization: `Bearer ${token}` });
const tracerProvider = (service: string, exporter: 'proto' | 'json') =>
  new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': service, 'service.version': '2.4.1', 'deployment.environment.name': 'production' }),
    spanProcessors: [
      new BatchSpanProcessor(
        exporter === 'proto'
          ? new ProtoTraceExporter({ url: `${base}/v1/traces`, headers: headers() })
          : new JsonTraceExporter({ url: `${base}/v1/traces`, headers: headers() }),
      ),
    ],
  });
const traceOf = async (traceId: string) => {
  const r = await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/traces/${traceId}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json().data;
};

describe('OTLP/HTTP ingestion', () => {
  it('turns a two-service protobuf trace into linked transactions with their spans', async () => {
    const t0 = Date.now() - 60_000;
    const api = tracerProvider('orders-api', 'proto');
    const inv = tracerProvider('inventory', 'proto');

    const server = api.getTracer('http').startSpan('GET /orders/42', {
      kind: SpanKind.SERVER,
      startTime: t0,
      attributes: { 'http.request.method': 'GET', 'http.route': '/orders/:id', 'url.full': 'https://shop.example.com/orders/42', 'http.response.status_code': 200 },
    });
    const inApi = trace.setSpan(context.active(), server);
    const client = api.getTracer('http').startSpan('POST', { kind: SpanKind.CLIENT, startTime: t0 + 10, attributes: { 'http.request.method': 'POST', 'url.full': 'http://inventory/reserve' } }, inApi);
    // The callee continues the trace from the client span (W3C traceparent).
    const remote = trace.setSpan(context.active(), trace.wrapSpanContext({ ...client.spanContext(), isRemote: true }));
    const callee = inv.getTracer('http').startSpan('POST /reserve', {
      kind: SpanKind.SERVER,
      startTime: t0 + 12,
      attributes: { 'http.request.method': 'POST', 'http.route': '/reserve', 'http.response.status_code': 503 },
    }, remote);
    const db = inv.getTracer('pg').startSpan('UPDATE stock', { kind: SpanKind.CLIENT, startTime: t0 + 15, attributes: { 'db.system.name': 'postgresql', 'db.query.text': 'UPDATE stock SET n = n - $1 WHERE sku = $2' } }, trace.setSpan(remote, callee));
    db.end(t0 + 40);
    callee.setStatus({ code: SpanStatusCode.ERROR, message: 'out of stock' });
    callee.end(t0 + 45);
    client.end(t0 + 50);
    server.end(t0 + 120);
    await Promise.all([api.forceFlush(), inv.forceFlush()]);
    await drain(ctx);

    const tr = await traceOf(server.spanContext().traceId);
    const byName = Object.fromEntries(tr.transactions.map((x: { name: string }) => [x.name, x]));
    expect(Object.keys(byName).sort()).toEqual(['GET /orders/:id', 'POST /reserve']);
    expect(byName['GET /orders/:id']).toMatchObject({ op: 'http.server', status: 'ok', httpMethod: 'GET', httpStatus: 200, service: 'orders-api', release: '2.4.1', environment: 'production', parentSpanId: null, durationMs: 120 });
    expect(byName['POST /reserve']).toMatchObject({ service: 'inventory', status: 'error', httpStatus: 503, parentSpanId: client.spanContext().spanId, durationMs: 33 });
    const spans = Object.fromEntries(tr.spans.map((x: { op: string }) => [x.op, x]));
    expect(spans['http.client']).toMatchObject({ transactionSpanId: server.spanContext().spanId, spanId: client.spanContext().spanId, description: 'POST http://inventory/reserve', durationMs: 40 });
    expect(spans['db.query']).toMatchObject({ transactionSpanId: callee.spanContext().spanId, description: 'UPDATE stock SET n = n - $1 WHERE sku = $2', durationMs: 25 });
    await Promise.all([api.shutdown(), inv.shutdown()]);
  });

  it('accepts OTLP/JSON traces too', async () => {
    const p = tracerProvider('worker', 'json');
    const job = p.getTracer('jobs').startSpan('send-invoices', { kind: SpanKind.CONSUMER, attributes: { 'messaging.system': 'rabbitmq' } });
    job.end();
    await p.forceFlush();
    await drain(ctx);
    const tr = await traceOf(job.spanContext().traceId);
    expect(tr.transactions).toEqual([expect.objectContaining({ name: 'send-invoices', op: 'queue.process', service: 'worker' })]);
    await p.shutdown();
  });

  it('stores logs from protobuf and JSON exporters, linked to the active trace', async () => {
    const tp = tracerProvider('billing', 'proto');
    const span = tp.getTracer('t').startSpan('charge');
    for (const kind of ['proto', 'json'] as const) {
      const lp = new LoggerProvider({
        resource: resourceFromAttributes({ 'service.name': 'billing', 'host.name': 'node-7' }),
        processors: [new BatchLogRecordProcessor({ exporter: kind === 'proto' ? new ProtoLogExporter({ url: `${base}/v1/logs`, headers: headers() }) : new JsonLogExporter({ url: `${base}/v1/logs`, headers: headers() }) })],
      });
      lp.getLogger('billing.charges').emit({
        severityNumber: SeverityNumber.WARN,
        severityText: 'WARN',
        body: `card declined (${kind})`,
        attributes: { 'payment.attempt': 3, 'payment.provider': 'acme' },
        context: trace.setSpan(context.active(), span),
      });
      await lp.forceFlush();
      await lp.shutdown();
    }
    span.end();
    await drain(ctx);
    const rows = await telemetryRows(ctx, 'logs', { projectId: project, orderBy: 'message' });
    expect(rows.map((r) => r.message)).toEqual(['card declined (json)', 'card declined (proto)']);
    for (const r of rows) {
      expect(r).toMatchObject({ severity: SEVERITY_LEVEL.WARN, service: 'billing', host_id: 'node-7', trace_id: span.spanContext().traceId, span_id: span.spanContext().spanId });
      expect(r.attributes).toMatchObject({ 'payment.attempt': 3, 'payment.provider': 'acme' });
    }
    await tp.shutdown();
  });

  const post = (signal: string, body: Buffer | string, h: Record<string, string> = {}) =>
    fetch(`${base}/v1/${signal}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers(), ...h }, body: typeof body === 'string' ? body : new Uint8Array(body) });
  const jsonLogs = (records: object[]) => JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'raw' } }] }, scopeLogs: [{ logRecords: records }] }] });

  it('is idempotent for retried exports, and handles gzip', async () => {
    const body = jsonLogs([{ timeUnixNano: String(BigInt(Date.now() - 5000) * 1_000_000n), severityNumber: 17, body: { stringValue: 'boom' } }]);
    for (let i = 0; i < 3; i++) expect((await post('logs', gzipSync(body), { 'content-encoding': 'gzip' })).status).toBe(200);
    await drain(ctx);
    const rows = await telemetryRows(ctx, 'logs', { projectId: project });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ message: 'boom', severity: SEVERITY_LEVEL.ERROR, service: 'raw' });
  });

  it('turns recorded exceptions into issues: span events and error logs, deduplicated, grouped by stack trace', async () => {
    const DOTNET = (line: number) => `System.InvalidOperationException: Order could not be saved
   at Shop.Api.Services.OrderService.<CreateAsync>d__4.MoveNext() in /src/Shop.Api/Services/OrderService.cs:line ${line}
   at Shop.Api.Controllers.OrdersController.Create(CreateOrder body) in /src/Shop.Api/Controllers/OrdersController.cs:line 22
   at Microsoft.AspNetCore.Routing.EndpointMiddleware.Invoke(HttpContext httpContext)`;
    const tp = tracerProvider('shop-api', 'proto');
    const lp = new LoggerProvider({
      resource: resourceFromAttributes({ 'service.name': 'shop-api', 'service.version': '2.4.1' }),
      processors: [new BatchLogRecordProcessor({ exporter: new ProtoLogExporter({ url: `${base}/v1/logs`, headers: headers() }) })],
    });
    const traceIds: string[] = [];
    // Two requests fail the same way (one build later: other line numbers); each exception is recorded on the server span
    // AND logged by the framework, as ASP.NET Core with OpenTelemetry does.
    for (const line of [57, 61]) {
      const span = tp.getTracer('http').startSpan('POST orders', { kind: SpanKind.SERVER, attributes: { 'http.request.method': 'POST', 'http.route': 'orders', 'url.full': 'https://shop.test/orders?api_key=abc', 'http.response.status_code': 500 } });
      const attributes = { 'exception.type': 'System.InvalidOperationException', 'exception.message': 'Order could not be saved', 'exception.stacktrace': DOTNET(line) };
      span.addEvent('exception', attributes);
      span.setStatus({ code: SpanStatusCode.ERROR });
      lp.getLogger('Microsoft.AspNetCore.Diagnostics.ExceptionHandlerMiddleware').emit({
        severityNumber: SeverityNumber.ERROR, body: 'An unhandled exception has occurred while executing the request.', attributes, context: trace.setSpan(context.active(), span),
      });
      span.end();
      traceIds.push(span.spanContext().traceId);
    }
    // Another exception, recorded with the API's own helper (JavaScript stack trace).
    const other = tp.getTracer('jobs').startSpan('sync-stock', { kind: SpanKind.CONSUMER });
    other.recordException(new RangeError('stock below zero'));
    other.end();
    await tp.forceFlush();
    await lp.forceFlush();
    await drain(ctx);

    const list = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/issues?sort=events`)).json().data;
    expect(list.map((i: { exceptionType: string; timesSeen: number }) => [i.exceptionType, i.timesSeen]).sort()).toEqual([['RangeError', 1], ['System.InvalidOperationException', 2]]);
    const issue = list.find((i: { exceptionType: string }) => i.exceptionType === 'System.InvalidOperationException');
    expect(issue).toMatchObject({ title: 'System.InvalidOperationException: Order could not be saved', culprit: 'CreateAsync in Shop.Api/Services/OrderService.cs', grouping: 'stacktrace', lastRelease: '2.4.1' });
    const events = (await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/events`)).json().data;
    expect(events.map((e: { traceId: string }) => e.traceId).sort()).toEqual([...traceIds].sort());
    expect(events[0].data.request).toMatchObject({ method: 'POST', route: 'orders', status_code: 500, url: 'https://shop.test/orders?api_key=[Filtered]' });
    expect(events[0].data.exceptions[0].stacktrace.frames.at(-1)).toMatchObject({ function: 'CreateAsync', in_app: true });
    // The logs themselves are still stored as logs.
    expect(await telemetryRows(ctx, 'logs', { projectId: project })).toHaveLength(2);
    await tp.shutdown();
    await lp.shutdown();
  });

  it('reports dropped items as partial success, and answers errors the OTLP way', async () => {
    const now = String(BigInt(Date.now()) * 1_000_000n);
    const traces = JSON.stringify({
      resourceSpans: [{ scopeSpans: [{ spans: [
        { traceId: 'not-hex', spanId: 'zz', name: 'bad ids', startTimeUnixNano: now, endTimeUnixNano: now },
        { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'fine', kind: 2, startTimeUnixNano: now, endTimeUnixNano: now },
      ] }] }],
    });
    const ok = await post('traces', traces);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ partialSuccess: { rejectedSpans: '1', errorMessage: expect.stringContaining('without valid trace/span id') } });

    // Agent keys may send logs but not traces: every span is rejected (not retryable), reported as partial success.
    const agent = (await createKey(ctx, s, { type: 'AGENT', projectId: project })).token;
    const denied = await post('traces', traces, { authorization: `Bearer ${agent}` });
    expect(denied.status).toBe(200);
    expect((await denied.json()).partialSuccess).toMatchObject({ rejectedSpans: '2', errorMessage: expect.stringContaining('event_type_not_allowed') });

    expect((await post('logs', jsonLogs([]), { authorization: 'Bearer nope' })).status).toBe(401);
    const bad = await post('traces', Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]), { 'content-type': 'application/x-protobuf' });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('content-type')).toBe('application/x-protobuf');
    expect((await post('logs', '[1,2]')).status).toBe(400);
  });
});
