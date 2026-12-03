// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Monitor from '../src/index';
import { parseStack, scrubUrl, toExceptions } from '../src/errors';
import type { OutgoingEvent } from '../src/types';

let sent: OutgoingEvent[] = [];
let appFetch: ReturnType<typeof vi.fn>;
beforeEach(() => {
  sent = [];
  sessionStorage.clear();
  localStorage.clear();
  appFetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/api/v1/ingest/')) {
      sent.push(...(JSON.parse(init!.body as string).events as OutgoingEvent[]));
      return new Response('{"accepted":1,"rejected":[]}', { status: 202 });
    }
    return new Response('nope', { status: String(url).includes('/boom') ? 503 : 200 });
  });
  vi.stubGlobal('fetch', appFetch);
  vi.stubGlobal('navigator', { sendBeacon: () => true, onLine: true, language: 'en' });
});
afterEach(() => {
  Monitor.close();
  vi.unstubAllGlobals();
});
const init = () => Monitor.init({ endpoint: 'https://m.example.com', apiKey: 'mk_pub_test1234test1234', flushInterval: 20, features: { pageViews: false } });
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const errors = () => sent.filter((e) => e.event_type === 'ERROR');

describe('stack parsing', () => {
  it('parses V8 stacks, oldest frame first, marks in-app frames', () => {
    const frames = parseStack(
      `TypeError: x is undefined
    at renderCart (https://shop.test/assets/app.js:10:5)
    at async loadPage (https://shop.test/assets/app.js:20:7)
    at https://cdn.other.test/vendor.js:1:99`,
      'https://shop.test',
    );
    expect(frames).toEqual([
      { filename: 'https://cdn.other.test/vendor.js', lineno: 1, colno: 99, in_app: false },
      { filename: 'https://shop.test/assets/app.js', function: 'loadPage', lineno: 20, colno: 7, in_app: true },
      { filename: 'https://shop.test/assets/app.js', function: 'renderCart', lineno: 10, colno: 5, in_app: true },
    ]);
  });
  it('parses Firefox/Safari stacks', () => {
    expect(parseStack('handler@https://shop.test/app.js?token=abc:3:4\n@https://shop.test/app.js:9:1', 'https://shop.test')).toEqual([
      { filename: 'https://shop.test/app.js', lineno: 9, colno: 1, in_app: true },
      { filename: 'https://shop.test/app.js?token=[Filtered]', function: 'handler', lineno: 3, colno: 4, in_app: true },
    ]);
  });
  it('follows error causes and handles non-errors', () => {
    const e = Object.assign(new Error('outer'), { cause: new RangeError('inner') });
    expect(toExceptions(e, '', 'manual', true).map((x) => x.type)).toEqual(['Error', 'RangeError']);
    expect(toExceptions({ code: 42 }, '', 'onunhandledrejection', false)[0]).toMatchObject({ type: 'UnhandledRejection', value: '{"code":42}' });
    expect(scrubUrl('/x?password=1&q=2')).toBe('/x?password=[Filtered]&q=2');
  });
});

describe('error capture', () => {
  it('captures uncaught errors and unhandled rejections with breadcrumbs', async () => {
    init();
    Monitor.addBreadcrumb('checkout', 'clicked pay');
    window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('cart is undefined'), message: 'cart is undefined' }));
    const rejection = new Event('unhandledrejection') as Event & { reason: unknown };
    rejection.reason = new Error('fetch failed');
    window.dispatchEvent(rejection);
    await tick();
    const [a, b] = errors();
    expect(a!.data.exceptions).toMatchObject([{ type: 'TypeError', value: 'cart is undefined', mechanism: { type: 'onerror', handled: false } }]);
    expect((a!.data.breadcrumbs as { category: string }[]).map((c) => c.category)).toContain('checkout');
    expect(a!.severity).toBe('ERROR');
    expect(b!.data.exceptions).toMatchObject([{ type: 'Error', value: 'fetch failed', mechanism: { type: 'onunhandledrejection' } }]);
  });

  it('captureException with user, tags and fingerprint; deduplicates loops; honours ignoreErrors', async () => {
    Monitor.init({ endpoint: 'https://m.example.com', apiKey: 'mk_pub_test1234test1234', flushInterval: 20, features: { pageViews: false }, ignoreErrors: [/ResizeObserver/] });
    Monitor.setUser('u-1');
    const err = new Error('payment failed');
    for (let i = 0; i < 5; i++) Monitor.captureException(err, { tags: { gateway: 'x' }, fingerprint: ['payments'] });
    Monitor.captureException(new Error('ResizeObserver loop limit exceeded'));
    await tick();
    expect(errors()).toHaveLength(1);
    expect(errors()[0]!.data).toMatchObject({ user_id: 'u-1', tags: { gateway: 'x' }, fingerprint: ['payments'] });
  });

  it('reports 5xx responses, records requests as breadcrumbs, and ignores its own ingestion calls', async () => {
    init();
    await fetch('https://api.shop.test/ok');
    await fetch('https://api.shop.test/boom?api_key=secret', { method: 'POST' });
    await tick();
    const http = errors();
    expect(http).toHaveLength(1);
    expect(http[0]!.data.exceptions).toMatchObject([{ type: 'HTTPError', value: 'POST https://api.shop.test/boom → 503' }]);
    const crumbs = http[0]!.data.breadcrumbs as { category: string; message: string }[];
    expect(crumbs.filter((c) => c.category === 'http').map((c) => c.message)).toEqual(['GET https://api.shop.test/ok', 'POST https://api.shop.test/boom?api_key=[Filtered]']);
    expect(JSON.stringify(sent)).not.toContain('secret');
  });

  it('reports failed resource loads', async () => {
    init();
    const img = document.createElement('img');
    img.src = 'https://shop.test/missing.png';
    document.body.appendChild(img);
    img.dispatchEvent(new Event('error'));
    await tick();
    expect(errors()[0]!.data.exceptions).toMatchObject([{ type: 'ResourceError', value: 'Failed to load img https://shop.test/missing.png' }]);
  });

  it('restores fetch and console on close and never throws', () => {
    const originalWarn = console.warn;
    init();
    expect(globalThis.fetch).not.toBe(appFetch);
    expect(() => Monitor.captureException(undefined)).not.toThrow();
    expect(() => Monitor.captureException(Object.create(null))).not.toThrow();
    Monitor.close();
    expect(globalThis.fetch).toBe(appFetch);
    expect(console.warn).toBe(originalWarn);
  });
});
