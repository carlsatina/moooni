import { createServer, type Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Monitor, NodeClient, type OutgoingEvent } from '../src/index.ts';
import { parseStack } from '../src/stack.ts';
import { storage } from '../src/context.ts';
import { expressErrorHandler, expressRequestHandler } from '../src/integrations/express.ts';
import { pinoStream } from '../src/integrations/pino.ts';

let server: Server;
let endpoint: string;
let received: OutgoingEvent[] = [];
let status = 202;
let headersSeen: Record<string, string | string[] | undefined>[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      headersSeen.push(req.headers);
      if (status === 202) received.push(...JSON.parse(gunzipSync(Buffer.concat(chunks)).toString()).events);
      res.writeHead(status, status === 429 ? { 'retry-after': '1' } : {}).end('{"accepted":1,"rejected":[]}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());
let client: NodeClient;
beforeEach(() => {
  received = [];
  headersSeen = [];
  status = 202;
  client = new NodeClient({ endpoint, apiKey: 'mk_srv_test', service: 'api', release: '2.0.0', environment: 'test', captureUnhandled: false, flushInterval: 10 });
});
afterEach(() => client.close(100));

describe('node SDK', () => {
  it('captures errors with in-app frames, source context and causes', async () => {
    function chargeCard() {
      throw new Error('card declined', { cause: new TypeError('gateway returned undefined') });
    }
    try {
      chargeCard();
    } catch (e) {
      client.captureException(e, { tags: { gateway: 'stripe', apiKey: 'sk_live_x' } });
    }
    await client.flush();
    expect(headersSeen[0]).toMatchObject({ 'content-encoding': 'gzip', authorization: 'Bearer mk_srv_test' });
    const [e] = received;
    expect(e).toMatchObject({ event_type: 'ERROR', severity: 'ERROR', service: 'api', release: '2.0.0', environment: 'test' });
    const ex = e!.data.exceptions as { type: string; stacktrace: { frames: { function?: string; in_app: boolean; context_line?: string; filename: string }[] } }[];
    expect(ex.map((x) => x.type)).toEqual(['Error', 'TypeError']);
    const top = ex[0]!.stacktrace.frames.at(-1)!;
    expect(top).toMatchObject({ function: 'chargeCard', in_app: true });
    expect(top.filename).toMatch(/(^|\/)test\/sdk-node\.test\.ts$/);
    expect(top.context_line).toContain("throw new Error('card declined'");
    expect(e!.data.tags).toEqual({ gateway: 'stripe', apiKey: '[Filtered]' });
  });

  it('marks node_modules and node: frames as library code', () => {
    const frames = parseStack(
      `Error: x
    at handler (/app/src/routes.ts:10:5)
    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`,
      '/app',
      false,
    );
    expect(frames.map((f) => [f.filename, f.module, f.in_app])).toEqual([
      ['node:internal/process/task_queues', undefined, false],
      ['node_modules/express/lib/router/layer.js', 'express:lib/router/layer', false],
      ['src/routes.ts', undefined, true],
    ]);
  });

  it('propagates request context (request id, W3C trace) into logs and errors via Express middleware', async () => {
    const req = { method: 'POST', url: '/orders/42?token=abc', originalUrl: '/orders/42?token=abc', headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'x-request-id': 'req-1' }, route: { path: '/orders/:id' } };
    const finish: (() => void)[] = [];
    const res = { statusCode: 500, headers: {} as Record<string, string>, setHeader(k: string, v: string) { this.headers[k] = v; }, on(_: string, fn: () => void) { finish.push(fn); } };
    await new Promise<void>((resolve) =>
      expressRequestHandler(() => client)(req, res, () => {
        setTimeout(() => {
          client.log('INFO', 'creating order', { orderId: 42, password: 'x' });
          client.setUser('u-9');
          expressErrorHandler(() => client)(new Error('db down'), req, res, () => resolve());
        }, 1);
      }),
    );
    finish.forEach((f) => f());
    await client.flush();
    expect(res.headers['x-request-id']).toBe('req-1');
    const log = received.find((e) => e.event_type === 'LOG')!;
    const err = received.find((e) => e.event_type === 'ERROR')!;
    for (const e of [log, err]) expect(e).toMatchObject({ request_id: 'req-1', trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' });
    expect(log.attributes).toEqual({ orderId: 42, password: '[Filtered]' });
    expect(err.data).toMatchObject({ user_id: 'u-9', request: { method: 'POST', url: '/orders/42', route: '/orders/:id' } });
    expect((err.data.breadcrumbs as { message: string }[]).map((b) => b.message)).toContain('creating order');
  });

  it('keeps request scopes isolated under concurrency', async () => {
    await Promise.all(
      ['a', 'b', 'c'].map((id) =>
        client.withScope(async () => {
          await new Promise((r) => setTimeout(r, Math.random() * 10));
          client.captureMessage(`from ${id}`);
        }, { requestId: id }),
      ),
    );
    await client.flush();
    expect(received.map((e) => [e.request_id, (e.data.exceptions as { value: string }[])[0]!.value]).sort()).toEqual([['a', 'from a'], ['b', 'from b'], ['c', 'from c']]);
    expect(storage.getStore()).toBeUndefined();
  });

  it('forwards pino lines as logs', async () => {
    const stream: Writable = pinoStream(() => client);
    stream.write(JSON.stringify({ level: 50, time: 1, msg: 'payment failed', name: 'payments', orderId: 'A1', err: { type: 'Error', message: 'boom', stack: 'Error: boom' } }) + '\n');
    stream.write('not json\n');
    await new Promise((r) => setTimeout(r, 5));
    await client.flush();
    expect(received[0]).toMatchObject({ event_type: 'LOG', severity: 'ERROR', data: { message: 'payment failed', logger: 'payments' }, attributes: { orderId: 'A1', 'error.message': 'boom' } });
  });

  it('retries after 429/5xx and survives an unreachable server', { timeout: 10_000 }, async () => {
    status = 429;
    client.captureMessage('one');
    await client.flush();
    expect(received).toHaveLength(0);
    status = 202;
    // Retry-After (1 s) is a floor; the transport adds jitter and resends on its own timer.
    for (let i = 0; i < 40 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(received).toHaveLength(1);

    const dead = new NodeClient({ endpoint: 'http://127.0.0.1:1', apiKey: 'k', captureUnhandled: false });
    expect(() => dead.captureMessage('x')).not.toThrow();
    expect(await dead.flush(500)).toBe(true);
    await dead.close(10);
  });
});

describe('application metrics through the client', () => {
  it('sends METRIC kind=otel events with the envelope, outside the request scope, on flush', async () => {
    const sales = client.counter('sales.completed', { unit: '{sale}' });
    client.withScope(() => {
      sales.add(1, { payment_method: 'cash' });
      client.histogram('checkout.duration', { unit: 'ms' }).record(42);
    });
    await client.withScope(() => client.flush());
    const metrics = received.filter((e) => e.event_type === 'METRIC' && e.data.kind === 'otel');
    expect(metrics.map((e) => e.data.name)).toEqual(['sales.completed', 'checkout.duration']);
    for (const e of metrics) {
      expect(e).toMatchObject({ service: 'api', release: '2.0.0', environment: 'test', host_id: expect.any(String) });
      expect(e).not.toHaveProperty('request_id');
      expect(e).not.toHaveProperty('trace_id');
    }
    expect(metrics[0]!.data.points).toEqual([expect.objectContaining({ attrs: { payment_method: 'cash' }, value: 1 })]);
    // A second flush with nothing new sends nothing more.
    const before = received.length;
    await client.flush();
    expect(received.length).toBe(before);
  });

  it('is off with metrics: false', async () => {
    const off = new NodeClient({ endpoint, apiKey: 'mk_srv_test', captureUnhandled: false, processMetrics: false, metrics: false, flushInterval: 10 });
    off.counter('ignored').add(1);
    await off.close(100);
    expect(received.filter((e) => e.data.name === 'ignored')).toEqual([]);
  });

  it('Monitor instruments created before init() record on the client initialized later', async () => {
    const early = Monitor.counter('early.counter');
    early.add(5); // no client yet: dropped, no throw
    Monitor.init({ endpoint, apiKey: 'mk_srv_test', captureUnhandled: false, processMetrics: false, flushInterval: 10 });
    early.add(2, { a: 'b' });
    Monitor.gauge('early.gauge').set(Number.NaN); // bad input never throws
    await Monitor.close(1000);
    const e = received.find((x) => x.data.name === 'early.counter');
    expect(e?.data.points).toEqual([expect.objectContaining({ attrs: { a: 'b' }, value: 2 })]);
  });
});
