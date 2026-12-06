import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, call, createCtx, createKey, createProject, drain, ingest, login, setupAdmin, telemetryRows, type Ctx, type Session } from './helpers.ts';
import { buildMmdb } from '../../apps/ingestion/test/mmdb-fixture.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let appId: string;
let token: string;
// A local GeoIP database for the visitors' addresses (generated: no licensed database in the repository).
const geoDb = join(mkdtempSync(join(tmpdir(), 'moooni-geo-')), 'country.mmdb');
writeFileSync(geoDb, buildMmdb({ '203.0.113.0/24': { country: { iso_code: 'NL' } }, '198.51.100.0/24': { country: { iso_code: 'JP' } } }));
beforeAll(async () => (ctx = await createCtx({ TRUST_PROXY: 'true', GEOIP_DB_PATH: geoDb })));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  const a = await call(ctx, s, 'POST', `/api/v1/projects/${project}/applications`, {
    name: 'Site',
    type: 'WEBSITE',
    url: 'https://shop.example.com',
    excludedIps: ['10.99.0.0/16'],
  });
  expect(a.statusCode).toBe(201);
  appId = a.json().data.id;
  token = (await createKey(ctx, s, { type: 'BROWSER_INGEST', projectId: project, applicationId: appId })).token;
});

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

let seq = 0;
const pv = (session: string, path: string, at: number, extra: Record<string, unknown> = {}) => ({
  event_type: 'PAGE_VIEW',
  session_id: session,
  timestamp: new Date(at).toISOString(),
  event_id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
  data: { url: `https://shop.example.com${path}`, title: `T ${path}`, screen: '1920x1080', language: 'en-US', ...extra },
});
const ev = (session: string, name: string, at: number, properties?: Record<string, unknown>) => ({
  event_type: 'CUSTOM_EVENT',
  session_id: session,
  timestamp: new Date(at).toISOString(),
  data: { name, path: '/checkout', ...(properties ? { properties } : {}) },
});
const send = (events: unknown[], ua = CHROME, ip = '203.0.113.7') =>
  ingest(ctx, token, events, { headers: { 'user-agent': ua, 'x-forwarded-for': ip } }).then((r) => {
    expect(r.statusCode).toBe(202);
    return r.json() as { accepted: number; rejected: { index: number; reason: string }[] };
  });
const get = async (path: string) => {
  const r = await call(ctx, s, 'GET', `/api/v1/projects/${project}/analytics/${path}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};

describe('website analytics', () => {
  it('enriches, filters bots/internal traffic, never stores IPs, and answers every query', async () => {
    const t = Date.now() - 20 * 60_000;
    const m = 60_000;
    // Visitor A (desktop): lands from Google via a UTM link, browses to checkout and converts.
    await send([
      pv('sa', '/?utm_source=Newsletter&utm_campaign=winter', t, { referrer: 'https://www.google.com/search?q=shoes' }),
      pv('sa', '/products', t + m),
      pv('sa', '/checkout', t + 2 * m),
      ev('sa', 'purchase', t + 3 * m, { amount: 500, coupon: 'X' }),
    ]);
    // Visitor B (iPhone): bounces on /products, arriving from an internal link (same-site referrer).
    await send([pv('sb', '/products', t + m, { referrer: 'https://shop.example.com/' })], IPHONE, '198.51.100.4');
    // Bot and internal-office traffic are dropped with explicit reasons.
    const bot = await send([pv('sx', '/', t)], 'Googlebot/2.1 (+http://www.google.com/bot.html)');
    expect(bot.rejected[0]?.reason).toBe('bot_filtered');
    const internal = await send([pv('sy', '/', t)], CHROME, '10.99.4.4');
    expect(internal.rejected[0]?.reason).toBe('excluded_internal_traffic');
    await drain(ctx);

    const rows = await telemetryRows(ctx, 'analytics_events', { orderBy: 'ts' });
    expect(rows).toHaveLength(5);
    const raw = JSON.stringify(rows);
    expect(raw).not.toContain('203.0.113.7');
    expect(raw).not.toContain('198.51.100.4');
    const first = rows[0]!;
    expect(first).toMatchObject({ path: '/', referrer_domain: 'google.com', utm_source: 'newsletter', utm_campaign: 'winter', browser: 'Chrome', os: 'Windows', device: 'desktop', screen: '1920x1080' });
    expect(first.visitor_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(rows.find((r) => r.session_id === 'sb')).toMatchObject({ referrer_domain: null, os: 'iOS', device: 'mobile' });
    expect(rows.find((r) => r.event_type === 2)).toMatchObject({ event_name: 'purchase', properties: { amount: 500, coupon: 'X' } });

    const from = new Date(t - m).toISOString();
    const qs = `from=${from}`;
    const sum = await get(`summary?${qs}`);
    expect(sum.data).toMatchObject({ pageviews: 4, events: 1, visitors: 2, sessions: 2, bounceRate: 0.5, pagesPerSession: 2 });
    expect(sum.data.avgSessionDurationSec).toBe(90); // (180 s + 0 s) / 2
    expect(sum.previous.pageviews).toBe(0);

    const ts = await get(`timeseries?${qs}&unit=hour`);
    expect(ts.data.reduce((a: number, p: { pageviews: number }) => a + p.pageviews, 0)).toBe(4);

    const pages = await get(`breakdown/path?${qs}`);
    expect(pages.data[0]).toMatchObject({ value: '/products', pageviews: 2, visitors: 2 });
    expect((await get(`breakdown/entry?${qs}`)).data.map((r: { value: string }) => r.value).sort()).toEqual(['/', '/products']);
    expect((await get(`breakdown/exit?${qs}`)).data.map((r: { value: string }) => r.value).sort()).toEqual(['/checkout', '/products']);
    expect((await get(`breakdown/referrer?${qs}`)).data).toEqual([{ value: 'google.com', pageviews: 1, events: 0, visitors: 1, sessions: 1 }]);
    expect((await get(`breakdown/device?${qs}`)).data.map((r: { value: string }) => r.value).sort()).toEqual(['desktop', 'mobile']);
    expect((await get(`breakdown/event?${qs}`)).data[0]).toMatchObject({ value: 'purchase', events: 1 });
    // Country from the local GeoIP database (the IP itself is never stored).
    const countries = (await get(`breakdown/country?${qs}`)).data.map((r: { value: string; visitors: number }) => [r.value, r.visitors]).sort();
    expect(countries).toEqual([['JP', 1], ['NL', 1]]);

    // Filters narrow every metric.
    const mobile = await get(`summary?${qs}&device=mobile`);
    expect(mobile.data).toMatchObject({ pageviews: 1, visitors: 1, sessions: 1, bounceRate: 1 });

    const funnel = await get(`funnel?${qs}&step=path:/&step=path:/products&step=event:purchase`);
    expect(funnel.data.map((d: { sessions: number }) => d.sessions)).toEqual([1, 1, 1]);
    const funnel2 = await get(`funnel?${qs}&step=path:/products&step=path:/checkout`);
    expect(funnel2.data).toMatchObject([{ sessions: 2, conversion: 1 }, { sessions: 1, conversion: 0.5, dropOff: 1 }]);

    const journeys = await get(`journeys?${qs}`);
    expect(journeys.data).toEqual(expect.arrayContaining([{ from: '/', to: '/products', sessions: 1 }, { from: '/products', to: '/checkout', sessions: 1 }]));

    const rt = await get('realtime');
    expect(rt.pageviews).toBe(4);
    expect(rt.pages[0]).toMatchObject({ value: '/products', visitors: 2 });

    // Goals: one path goal and one event goal.
    for (const g of [{ name: 'Checkout', type: 'PATH', value: '/check*' }, { name: 'Purchase', type: 'EVENT', value: 'purchase' }]) {
      expect((await call(ctx, s, 'POST', `/api/v1/projects/${project}/goals`, g)).statusCode).toBe(201);
    }
    const goals = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/goals?${qs}`)).json();
    expect(goals.data.map((g: { conversions: number; conversionRate: number }) => [g.conversions, g.conversionRate])).toEqual([[1, 0.5], [1, 0.5]]);
  });

  it('daily rollups answer long ranges with the same numbers as raw events', async () => {
    const day = 86_400_000;
    const today = Math.floor(Date.now() / day) * day;
    const t = today - 2 * day + 10 * 3_600_000; // two days ago, 10:00 UTC
    await send([pv('r1', '/', t), pv('r1', '/a', t + 60_000)]);
    await send([pv('r2', '/', t + 5000)], IPHONE, '198.51.100.9');
    await drain(ctx);

    const from = new Date(today - 3 * day).toISOString();
    const to = new Date(today).toISOString();
    const raw = await ctx.s.analytics.summary({ organizationId: s.orgId, projectId: project, from: new Date(from), to: new Date(to), device: 'desktop' });
    expect(raw.source).toBe('raw');
    // Before the rollup exists, completed days read as empty; today always comes from raw events.
    expect((await get(`summary?from=${from}`)).data.pageviews).toBe(0);
    await send([pv('r3', '/today', Date.now() - 1000)]);
    await drain(ctx);
    expect((await get(`summary?from=${from}`)).data.pageviews).toBe(1);

    await ctx.s.analytics.rollupDay(new Date(t));
    await ctx.s.analytics.rollupDay(new Date(t)); // idempotent
    const sum = await get(`summary?from=${from}&to=${to}`);
    expect(sum.source).toBe('rollup');
    expect(sum.data).toMatchObject({ pageviews: 3, visitors: 2, sessions: 2, bounceRate: 0.5, avgSessionDurationSec: 30 });
    // Hybrid: two rolled-up pageviews of "/" plus today's raw "/today".
    const hybrid = await get(`breakdown/path?from=${from}`);
    expect(hybrid.data.map((r: { value: string; pageviews: number }) => [r.value, r.pageviews])).toEqual([['/', 2], ['/a', 1], ['/today', 1]]);
    expect((await get(`summary?from=${from}`)).data.pageviews).toBe(4);
    const pages = await get(`breakdown/path?from=${from}&to=${to}`);
    expect(pages.data[0]).toMatchObject({ value: '/', pageviews: 2, visitors: 2 });
    expect((await get(`breakdown/entry?from=${from}&to=${to}`)).data[0]).toMatchObject({ value: '/', sessions: 2 });
    const series = await get(`timeseries?from=${from}&to=${to}&unit=day`);
    expect(series.data).toEqual([{ ts: new Date(today - 2 * day).toISOString(), pageviews: 3, visitors: 2, sessions: 2 }]);
  });

  it('rejects malformed analytics payloads and enforces tenancy', async () => {
    const r = await send([{ event_type: 'PAGE_VIEW', data: {} }, { event_type: 'CUSTOM_EVENT', data: { name: '' } }]);
    expect(r.rejected.map((x) => x.reason.split(':')[0])).toEqual(['invalid_data', 'invalid_data']);

    const other = await setupAdmin(ctx, 'other@example.com', 'Other').catch(() => null);
    expect(other).toBeNull(); // setup is single-use; tenancy for analytics follows projectAccess (covered in tenancy tests)
    const bad = await call(ctx, s, 'GET', `/api/v1/projects/${project}/analytics/funnel?step=path:/`);
    expect(bad.statusCode).toBe(400);
    const tz = await call(ctx, s, 'GET', `/api/v1/projects/${project}/analytics/timeseries?tz=Mars/Base`);
    expect(tz.statusCode).toBe(400);
  });

  it('lists sessions and shows one visit with its events and errors; organizations can turn this off', async () => {
    const t = Date.now() - 20 * 60_000;
    await send([pv('s-1', '/', t), pv('s-1', '/pricing', t + 30_000), ev('s-1', 'Signup clicked', t + 45_000, { plan: 'pro' }), pv('s-1', '/checkout', t + 60_000)]);
    await send([pv('s-2', '/blog', t + 5 * 60_000, { referrer: 'https://news.example.org/x' })], IPHONE, '198.51.100.4');
    // A browser error during s-1 (same session id) shows in its timeline. The same error also hits s-2, which carries
    // on browsing afterwards, and s-3, a session without analytics.
    const crash = (session: string, at: number) => ({
      event_type: 'ERROR', session_id: session, timestamp: new Date(at).toISOString(),
      data: { exceptions: [{ type: 'TypeError', value: "Cannot read properties of undefined (reading 'total')", stacktrace: { frames: [{ filename: 'https://shop.example.com/assets/app.js', function: 'renderCart', lineno: 1, colno: 2, in_app: true }] } }] },
    });
    const err = await ingest(ctx, token, [crash('s-1', t + 61_000), crash('s-2', t + 5 * 60_000 - 1000), crash('s-3', t + 6 * 60_000)], { headers: { 'user-agent': CHROME, 'x-forwarded-for': '203.0.113.7' } });
    expect(err.statusCode).toBe(202);
    await drain(ctx);

    const list = await get('sessions');
    expect(list.total).toBe(2);
    expect(list.data.map((x: { sessionId: string }) => x.sessionId)).toEqual(['s-2', 's-1']);
    expect(list.data[1]).toMatchObject({ pageviews: 3, events: 1, entry: '/', exit: '/checkout', durationSec: 60, country: 'NL', browser: 'Chrome', os: 'Windows', device: 'desktop' });
    expect(list.data[0]).toMatchObject({ entry: '/blog', referrer: 'news.example.org', country: 'JP', device: 'mobile' });
    expect(JSON.stringify(list)).not.toMatch(/203\.0\.113|198\.51\.100|visitor/i); // no addresses, no visitor hash
    const first = await get('sessions?limit=1');
    expect(first.data.map((x: { sessionId: string }) => x.sessionId)).toEqual(['s-2']);
    const next = await get(`sessions?limit=1&cursor=${first.nextCursor}`);
    expect(next.data.map((x: { sessionId: string }) => x.sessionId)).toEqual(['s-1']);
    expect(next.nextCursor).toBeNull();
    expect((await get('sessions?search=pricing')).data.map((x: { sessionId: string }) => x.sessionId)).toEqual(['s-1']);
    expect((await get('sessions?country=jp')).data.map((x: { sessionId: string }) => x.sessionId)).toEqual(['s-2']);

    const detail = (await get('sessions/s-1')).data;
    expect(detail.events.map((e: { type: string; path: string; name: string | null }) => [e.type, e.path, e.name])).toEqual([
      ['pageview', '/', null], ['pageview', '/pricing', null], ['event', '/checkout', 'Signup clicked'], ['pageview', '/checkout', null],
    ]);
    expect(detail.events[2].properties).toEqual({ plan: 'pro' });
    expect(detail.errors).toHaveLength(1);
    expect(detail.errors[0]).toMatchObject({ title: "TypeError: Cannot read properties of undefined (reading 'total')", level: 'error' });
    const issue = (await call(ctx, s, 'GET', `/api/v1/issues/${detail.errors[0].issueId}`)).json().data;
    expect(issue.projectId).toBe(project);
    // Impact: 3 sessions; of the 2 with analytics, s-1 ended at the error and s-2 carried on.
    const stats = (await call(ctx, s, 'GET', `/api/v1/issues/${detail.errors[0].issueId}`)).json().stats;
    expect(stats).toMatchObject({ sessions: 3, users: 0, sessionOutcome: { sampled: 3, tracked: 2, ended: 1 } });
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${project}/analytics/sessions/nope`)).statusCode).toBe(404);

    // A viewer may see sessions but not change the setting; an owner turns them off: totals stay, sessions are refused.
    const viewer = await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'viewer@example.com', name: 'Viewer', password: PASSWORD, role: 'VIEWER' });
    expect(viewer.statusCode, viewer.body).toBe(201);
    const vs = await login(ctx, 'viewer@example.com');
    expect((await call(ctx, vs, 'GET', `/api/v1/projects/${project}/analytics/sessions`)).statusCode).toBe(200);
    expect((await call(ctx, vs, 'PATCH', `/api/v1/organizations/${s.orgId}`, { analyticsSessions: false })).statusCode).toBe(403);
    const off = await call(ctx, s, 'PATCH', `/api/v1/organizations/${s.orgId}`, { analyticsSessions: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().data).toMatchObject({ analyticsSessions: false, name: expect.any(String) });
    expect((await call(ctx, s, 'GET', '/api/v1/auth/me')).json().organizations[0].analyticsSessions).toBe(false);
    for (const path of ['sessions', 'sessions/s-1']) {
      const r = await call(ctx, s, 'GET', `/api/v1/projects/${project}/analytics/${path}`);
      expect(r.statusCode).toBe(403);
      expect(r.json().error.message).toMatch(/turned off/);
    }
    expect((await get('summary')).data.sessions).toBe(2);
    const audit = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/audit-logs`)).json().data;
    expect(audit[0]).toMatchObject({ action: 'organization.updated', metadata: { analyticsSessions: false } });
    expect((await call(ctx, s, 'PATCH', `/api/v1/organizations/${s.orgId}`, {})).statusCode).toBe(400);
  });

  it('deleting a project removes its analytics data', async () => {
    await send([pv('d1', '/', Date.now() - 1000)]);
    await drain(ctx);
    await ctx.s.analytics.rollupDay(new Date());
    const count = async () =>
      (await telemetryRows(ctx, 'analytics_events', { projectId: project })).length +
      (await telemetryRows(ctx, 'analytics_daily', { projectId: project })).length;
    expect(Number(await count())).toBeGreaterThan(0);
    expect((await call(ctx, s, 'DELETE', `/api/v1/projects/${project}`)).statusCode).toBe(204);
    expect(Number(await count())).toBe(0);
  });

  it('does not store events of a deleted project that were still queued', async () => {
    await send([pv('q1', '/late', Date.now() - 1000)]); // accepted and queued, not written yet
    expect((await call(ctx, s, 'DELETE', `/api/v1/projects/${project}`)).statusCode).toBe(204);
    await drain(ctx);
    expect(await telemetryRows(ctx, 'analytics_events', { projectId: project })).toHaveLength(0);
  });
});
