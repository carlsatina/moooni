// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Monitor from '../src/index';
import { Transport } from '../src/transport';
import type { OutgoingEvent } from '../src/types';

type Call = { url: string; body: { events: OutgoingEvent[] }; headers: Record<string, string> };
let calls: Call[] = [];
let respond: () => Response | Promise<Response>;
let beacon: ReturnType<typeof vi.fn>;
const stubNavigator = (extra: Record<string, unknown> = {}) =>
  vi.stubGlobal('navigator', { sendBeacon: beacon, onLine: true, doNotTrack: null, language: 'en-US', ...extra });

beforeEach(() => {
  calls = [];
  respond = () => new Response(JSON.stringify({ accepted: 1, rejected: [] }), { status: 202 });
  beacon = vi.fn(() => true);
  stubNavigator();
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string), headers: init.headers as Record<string, string> });
      return respond();
    }),
  );
  history.replaceState(null, '', '/');
});
afterEach(() => {
  Monitor.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const base = { endpoint: 'https://m.example.com/', apiKey: 'mk_pub_testtesttesttesttest', flushInterval: 50 };
const events = () => calls.flatMap((c) => c.body.events);
const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

describe('browser SDK', () => {
  it('is a no-op before init and never throws', async () => {
    expect(() => Monitor.track('x')).not.toThrow();
    await expect(Monitor.flush()).resolves.toBeUndefined();
    expect(() => Monitor.init({} as never)).not.toThrow();
  });

  it('sends the landing page view and SPA route changes', async () => {
    Monitor.init(base);
    history.pushState(null, '', '/products?utm_source=news');
    history.pushState(null, '', '/products?utm_source=news'); // same route: ignored
    await tick();
    const pv = events().filter((e) => e.event_type === 'PAGE_VIEW');
    expect(pv.map((e) => e.data.path)).toEqual(['/', '/products']);
    expect(pv[1]!.data.url).toContain('/products?utm_source=news');
    expect(pv[1]!.data.referrer).toBeUndefined();
    expect(calls[0]!.url).toBe('https://m.example.com/api/v1/ingest/events');
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${base.apiKey}`);
  });

  it('tracks custom events with bounded properties and a stable session', async () => {
    Monitor.init({ ...base, features: { pageViews: false }, applicationId: 'app-1', environment: 'production', release: '1.0.0' });
    Monitor.track('checkout_completed', { productId: '123', amount: 500, nested: { a: 1 } as never });
    Monitor.track('second');
    await tick();
    const [a, b] = events();
    expect(a).toMatchObject({ event_type: 'CUSTOM_EVENT', application_id: 'app-1', environment: 'production', release: '1.0.0', data: { name: 'checkout_completed' } });
    expect(a!.data.properties).toEqual({ productId: '123', amount: 500, nested: '{"a":1}' });
    expect(a!.session_id).toBeTruthy();
    expect(b!.session_id).toBe(a!.session_id);
    expect(a!.event_id).not.toBe(b!.event_id);
  });

  it('batches by size', async () => {
    Monitor.init({ ...base, flushInterval: 10_000, maxBatchSize: 3, features: { pageViews: false } });
    Monitor.track('a');
    Monitor.track('b');
    await tick(20);
    expect(calls).toHaveLength(0);
    Monitor.track('c');
    await tick(20);
    expect(calls).toHaveLength(1);
    expect(events()).toHaveLength(3);
  });

  it('retries with backoff on 429 and honours Retry-After', async () => {
    let n = 0;
    respond = () => (n++ === 0 ? new Response('', { status: 429, headers: { 'retry-after': '1' } }) : new Response('{"accepted":1,"rejected":[]}', { status: 202 }));
    Monitor.init({ ...base, features: { pageViews: false } });
    Monitor.track('a');
    await tick();
    expect(calls).toHaveLength(1);
    await tick(400);
    expect(calls).toHaveLength(1); // still waiting for Retry-After
    await tick(1000);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.events[0]!.data.name).toBe('a');
  });

  it('survives network failures and stops on revoked keys', async () => {
    respond = () => Promise.reject(new TypeError('offline'));
    Monitor.init({ ...base, features: { pageViews: false } });
    Monitor.track('a');
    await tick();
    expect(calls).toHaveLength(1);
    respond = () => new Response('', { status: 401 });
    const t = new Transport({ endpoint: base.endpoint, apiKey: 'mk_pub_other_other_other', maxBatchSize: 1, maxQueueSize: 10, flushInterval: 10, debug: false });
    t.push({ event_type: 'LOG' } as OutgoingEvent);
    await tick(50);
    t.push({ event_type: 'LOG' } as OutgoingEvent);
    await tick(50);
    expect(calls.filter((c) => c.headers.authorization?.includes('other'))).toHaveLength(1);
  });

  it('bounds the queue', () => {
    const t = new Transport({ endpoint: base.endpoint, apiKey: base.apiKey, maxBatchSize: 1000, maxQueueSize: 5, flushInterval: 60_000, debug: false });
    for (let i = 0; i < 20; i++) t.push({ event_type: 'LOG', data: { i } } as unknown as OutgoingEvent);
    expect(t.size).toBe(5);
  });

  it('uses sendBeacon when the page is hidden and persists what it cannot send', () => {
    Monitor.init({ ...base, flushInterval: 60_000, features: { pageViews: false } });
    Monitor.track('a');
    window.dispatchEvent(new Event('pagehide'));
    expect(beacon).toHaveBeenCalledTimes(1);
    const [url] = beacon.mock.calls[0] as unknown as [string];
    expect(url).toContain('?key=mk_pub_');

    beacon.mockReturnValue(false);
    Monitor.track('b');
    window.dispatchEvent(new Event('pagehide'));
    expect(Object.keys(localStorage).some((k) => k.startsWith('moooni:q:'))).toBe(true);
  });

  it('restores persisted events on the next load', async () => {
    localStorage.setItem(`moooni:q:${base.apiKey.slice(-8)}`, JSON.stringify([{ event_type: 'CUSTOM_EVENT', data: { name: 'saved' } }]));
    Monitor.init({ ...base, features: { pageViews: false } });
    await tick();
    expect(events().map((e) => e.data.name)).toContain('saved');
  });

  it('respects Do Not Track, sampling, beforeSend and excluded paths', async () => {
    stubNavigator({ doNotTrack: '1' });
    Monitor.init({ ...base, respectDoNotTrack: true });
    Monitor.track('x');
    await tick();
    expect(calls).toHaveLength(0);
    stubNavigator();

    Monitor.init({ ...base, sampleRate: 0 });
    Monitor.track('x');
    await tick();
    expect(calls).toHaveLength(0);

    history.replaceState(null, '', '/admin/secret');
    Monitor.init({ ...base, excludePaths: ['/admin'], beforeSend: (e) => (e.data.name === 'drop' ? null : e) });
    Monitor.track('drop');
    Monitor.track('keep');
    await tick();
    expect(events().map((e) => e.event_type + ':' + (e.data.name ?? e.data.path))).toEqual(['CUSTOM_EVENT:keep']);
  });

  it('rate limits runaway event loops', async () => {
    Monitor.init({ ...base, maxEventsPerMinute: 10, maxBatchSize: 1000, features: { pageViews: false } });
    for (let i = 0; i < 100; i++) Monitor.track('spam');
    await tick();
    expect(events()).toHaveLength(10);
  });

  it('does not break the host app when beforeSend throws', async () => {
    Monitor.init({ ...base, features: { pageViews: false }, beforeSend: () => { throw new Error('boom'); } });
    expect(() => Monitor.track('x')).not.toThrow();
  });

  it('restores history methods on close', () => {
    const original = history.pushState;
    Monitor.init(base);
    expect(history.pushState).not.toBe(original);
    Monitor.close();
    expect(history.pushState).toBe(original);
  });
});
