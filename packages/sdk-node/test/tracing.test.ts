import { createServer, get as httpGet, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NodeClient, type OutgoingEvent } from '../src/index.ts';
import { fastifyIntegration } from '../src/integrations/fastify.ts';
import { instrumentPg, withSpan } from '../src/tracing.ts';

/** Two services in one process: "shop" (fetch → inventory) and "inventory" (http.get → a plain upstream, pg query). */
let ingest: Server;
let endpoint: string;
let events: OutgoingEvent[] = [];
let upstream: Server;
let upstreamUrl: string;
const upstreamHeaders: Record<string, string | string[] | undefined>[] = [];

beforeAll(async () => {
  ingest = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      events.push(...JSON.parse(gunzipSync(Buffer.concat(chunks)).toString()).events);
      res.writeHead(202).end('{"accepted":1,"rejected":[]}');
    });
  });
  upstream = createServer((req, res) => {
    upstreamHeaders.push(req.headers);
    res.end('ok');
  });
  for (const s of [ingest, upstream]) await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(ingest.address() as AddressInfo).port}`;
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});
afterAll(() => {
  ingest.close();
  upstream.close();
});
beforeEach(() => {
  events = [];
  upstreamHeaders.length = 0;
});

// A pg-like module: Client.prototype.query resolves after a few ms.
class FakeClient {
  query(text: string) {
    return new Promise((r) => setTimeout(() => r({ rows: [], rowCount: 3, text }), 5));
  }
}

async function services(rate: number) {
  const shopClient = new NodeClient({ endpoint, apiKey: 'k', service: 'shop', captureUnhandled: false, flushInterval: 10, tracesSampleRate: rate });
  const invClient = new NodeClient({ endpoint, apiKey: 'k', service: 'inventory', captureUnhandled: false, flushInterval: 10, tracesSampleRate: rate });
  instrumentPg({ Client: FakeClient as never });
  const inventory = Fastify();
  await inventory.register(fastifyIntegration(() => invClient));
  inventory.get('/stock/:sku', async () => {
    await new Promise<void>((r) => httpGet(`${upstreamUrl}/warehouse?key=secret`, (res) => res.resume().on('end', r)));
    await new FakeClient().query('SELECT qty FROM stock WHERE sku = $1');
    return { qty: 3 };
  });
  await inventory.listen({ port: 0, host: '127.0.0.1' });
  const invUrl = `http://127.0.0.1:${(inventory.server.address() as AddressInfo).port}`;
  const shop = Fastify();
  await shop.register(fastifyIntegration(() => shopClient));
  shop.get('/checkout/:id', async () => {
    const stock = await (await fetch(`${invUrl}/stock/abc`)).json();
    await withSpan('function', 'price calculation', () => new Promise((r) => setTimeout(r, 2)));
    return stock;
  });
  await shop.listen({ port: 0, host: '127.0.0.1' });
  const shopUrl = `http://127.0.0.1:${(shop.server.address() as AddressInfo).port}`;
  return {
    shopUrl,
    async close() {
      await shop.close();
      await inventory.close();
      await shopClient.close(500);
      await invClient.close(500);
    },
  };
}

describe('tracing', () => {
  it('links services into one trace through traceparent and records spans', async () => {
    const s = await services(1);
    const res = await fetch(`${s.shopUrl}/checkout/42`, { headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' } });
    expect(await res.json()).toEqual({ qty: 3 });
    await s.close();
    const txs = events.filter((e) => e.event_type === 'TRANSACTION');
    const shop = txs.find((e) => e.service === 'shop')!;
    const inv = txs.find((e) => e.service === 'inventory')!;
    expect(shop.trace_id).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(inv.trace_id).toBe(shop.trace_id);
    expect(shop.data).toMatchObject({ name: 'GET /checkout/:id', op: 'http.server', parent_span_id: 'b7ad6b7169203331', status: 'ok', http: { method: 'GET', status_code: 200 } });
    const shopSpans = shop.data.spans as { op: string; span_id: string; description: string; parent_span_id: string }[];
    const call = shopSpans.find((x) => x.op === 'http.client')!;
    expect(call.description).toMatch(/^GET http:\/\/127\.0\.0\.1:\d+\/stock\/abc$/);
    expect(call.parent_span_id).toBe(shop.span_id);
    expect(shopSpans.map((x) => x.op).sort()).toEqual(['function', 'http.client']);
    // The inventory segment hangs under the shop's outgoing call.
    expect(inv.data).toMatchObject({ name: 'GET /stock/:sku', parent_span_id: call.span_id });
    const invSpans = inv.data.spans as { op: string; description: string; data?: Record<string, unknown> }[];
    expect(invSpans.map((x) => x.op)).toEqual(['http.client', 'db.query']);
    expect(invSpans[0]!.description).toMatch(/\/warehouse$/); // query string dropped
    expect(invSpans[1]).toMatchObject({ description: 'SELECT qty FROM stock WHERE sku = $1', data: { 'db.rows': 3 } });
    expect(upstreamHeaders[0]!.traceparent).toMatch(new RegExp(`^00-${shop.trace_id}-[0-9a-f]{16}-01$`));
    // Ingestion calls of the SDK itself are not traced.
    expect(events.some((e) => JSON.stringify(e.data).includes(endpoint))).toBe(false);
  });

  it('propagates the trace without recording anything when tracing is off', async () => {
    const s = await services(0);
    await fetch(`${s.shopUrl}/checkout/1`);
    await s.close();
    expect(events.filter((e) => e.event_type === 'TRANSACTION')).toEqual([]);
    expect(upstreamHeaders[0]!.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
  });

  it('runs jobs as transactions', async () => {
    const c = new NodeClient({ endpoint, apiKey: 'k', service: 'worker', captureUnhandled: false, flushInterval: 10, tracesSampleRate: 1 });
    await c.runTransaction('send-invoices', 'job', async () => {
      await withSpan('db.query', 'SELECT 1', async () => undefined);
    });
    await expect(c.runTransaction('fails', 'job', async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await c.close(500);
    const txs = events.filter((e) => e.event_type === 'TRANSACTION');
    expect(txs.map((t) => [t.data.name, t.data.status])).toEqual([['send-invoices', 'ok'], ['fails', 'error']]);
  });
});
