// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Monitor from '../src/index';
import type { OutgoingEvent } from '../src/types';

let sent: OutgoingEvent[] = [];
let apiCalls: { url: string; traceparent: string | null }[] = [];
beforeEach(() => {
  sent = [];
  apiCalls = [];
  vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => true), onLine: true, doNotTrack: null, language: 'en-US' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      if (String(input).startsWith('https://m.example.com')) sent.push(...JSON.parse(init!.body as string).events);
      else apiCalls.push({ url: String(input), traceparent: new Headers(init?.headers).get('traceparent') });
      return new Response('{"accepted":1,"rejected":[]}', { status: String(input).includes('/fail') ? 503 : 202 });
    }),
  );
  history.replaceState(null, '', '/shop');
});
afterEach(() => {
  Monitor.close();
  vi.unstubAllGlobals();
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const txs = () => sent.filter((e) => e.event_type === 'TRANSACTION');

describe('browser tracing', () => {
  it('records the page load with request spans and propagates traceparent to configured backends only', async () => {
    Monitor.init({ endpoint: 'https://m.example.com', apiKey: 'mk_pub_testtesttesttesttest', flushInterval: 50, tracesSampleRate: 1, tracePropagationTargets: ['https://api.example.com'], features: { pageViews: false } });
    await fetch('https://api.example.com/cart?id=7');
    await fetch('https://cdn.other.com/lib.js');
    await fetch('https://api.example.com/fail');
    await wait(1300);
    await Monitor.flush();
    expect(apiCalls[1]!.traceparent).toBeNull();
    const [tp] = apiCalls;
    const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(tp!.traceparent!)!;
    expect(m).not.toBeNull();
    const [load] = txs();
    expect(load).toMatchObject({ trace_id: m[1], data: { name: '/shop', op: 'pageload', status: 'ok', sample_rate: 1 } });
    const spans = load!.data.spans as { span_id: string; op: string; description: string; status: string; parent_span_id: string }[];
    const cart = spans.find((s) => s.span_id === m[2])!;
    expect(cart).toMatchObject({ op: 'http.client', description: 'GET https://api.example.com/cart', status: 'ok', parent_span_id: load!.span_id });
    expect(spans.find((s) => s.description === 'GET https://api.example.com/fail')!.status).toBe('error');
    expect(load!.data.measurements).toMatchObject({ cls: 0 });
  });

  it('starts a navigation transaction on SPA route changes', async () => {
    Monitor.init({ endpoint: 'https://m.example.com', apiKey: 'mk_pub_testtesttesttesttest', flushInterval: 50, tracesSampleRate: 1, features: { pageViews: false }, routeName: (p) => p.replace(/\/\d+/g, '/:id') });
    history.pushState(null, '', '/orders/42');
    await fetch('/api/orders/42');
    await wait(1300);
    await Monitor.flush();
    const nav = txs().find((t) => t.data.op === 'navigation')!;
    expect(nav.data.name).toBe('/orders/:id');
    // Same-origin requests always carry the trace.
    expect(apiCalls[0]!.traceparent).toContain(nav.trace_id);
    expect(txs().filter((t) => t.data.op === 'pageload')).toHaveLength(1); // ended by the navigation
  });

  it('sends nothing when tracing is off', async () => {
    Monitor.init({ endpoint: 'https://m.example.com', apiKey: 'mk_pub_testtesttesttesttest', flushInterval: 50, features: { pageViews: false } });
    await fetch('/api/x');
    await wait(1200);
    await Monitor.flush();
    expect(txs()).toEqual([]);
    expect(apiCalls[0]!.traceparent).toBeNull();
  });
});
