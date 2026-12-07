import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PASSWORD, call, createCtx, createKey, createProject, drain, ingest, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let token: string;
beforeAll(async () => (ctx = await createCtx()));
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  token = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project })).token;
});

const frames = (fn = 'chargeCard', line = 10) => [
  { filename: '/srv/app/node_modules/fastify/lib/route.js', function: 'handler', lineno: 1, in_app: false },
  { filename: `/srv/releases/r${line}/app/dist/payments.js`, function: fn, lineno: line, colno: 3, in_app: true },
];
const errorEvent = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  event_type: 'ERROR',
  event_id: randomUUID(),
  timestamp: new Date().toISOString(),
  environment: 'production',
  release: '1.0.0',
  service: 'payments',
  trace_id: 'trace-1',
  attributes: { orderId: 'A-1', password: 'hunter2' },
  ...over,
  data: {
    exceptions: [{ type: 'CardDeclinedError', value: 'card 4242 declined', stacktrace: { frames: frames() }, mechanism: { type: 'onerror', handled: false } }],
    breadcrumbs: [
      { category: 'http', message: 'POST https://api.pay.test/charge?token=abc123&amount=5', data: { authorization: 'Bearer abcdefghijk', status: 402 } },
    ],
    request: { method: 'POST', url: 'https://shop.test/pay?api_key=xyz&step=2', route: '/pay' },
    user_id: 'user-1',
    ...data,
  },
});
const send = async (events: unknown[]) => {
  const r = await ingest(ctx, token, events, { path: 'errors' });
  expect(r.statusCode, r.body).toBe(202);
  return r.json();
};
const issues = async (qs = '') => (await call(ctx, s, 'GET', `/api/v1/projects/${project}/issues${qs}`)).json();

describe('error monitoring', () => {
  it('groups 10 000 occurrences of the same error into one issue, across releases and line numbers', async () => {
    const N = 10_000;
    const fast = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 50_000 })).token;
    const all = Array.from({ length: N }, (_, i) =>
      errorEvent({ release: i < N / 2 ? '1.0.0' : '1.1.0' }, { exceptions: [{ type: 'CardDeclinedError', value: `card ${i} declined`, stacktrace: { frames: frames('chargeCard', 10 + (i % 7)) } }], user_id: `u${i % 10}` }),
    );
    for (let i = 0; i < N; i += 1000) expect((await ingest(ctx, fast, all.slice(i, i + 1000), { path: 'errors' })).statusCode).toBe(202);
    await drain(ctx);
    const list = await issues();
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ timesSeen: N, status: 'unresolved', firstRelease: '1.0.0', lastRelease: '1.1.0', grouping: 'stacktrace', environments: ['production'] });
    expect(list.data[0].hourly.reduce((a: number, b: number) => a + b, 0)).toBe(N);
    const detail = (await call(ctx, s, 'GET', `/api/v1/issues/${list.data[0].id}`)).json();
    expect(detail.stats.users).toBe(10);
    expect(detail.stats.releases.map((r: { release: string }) => r.release).sort()).toEqual(['1.0.0', '1.1.0']);
  });

  it('is idempotent on retries and separates different errors', async () => {
    const e = errorEvent();
    await send([e, e]);
    await send([e]);
    await send([errorEvent({}, { exceptions: [{ type: 'TimeoutError', value: 'gateway timeout', stacktrace: { frames: frames('callGateway') } }] })]);
    await drain(ctx);
    const list = await issues('?sort=events');
    // Both have one event: compare without depending on the tie order.
    expect(list.data.map((i: { exceptionType: string; timesSeen: number }) => [i.exceptionType, i.timesSeen]).sort()).toEqual([['CardDeclinedError', 1], ['TimeoutError', 1]]);
  });

  it('scrubs secrets from attributes, URLs, breadcrumbs and messages', async () => {
    await send([errorEvent({}, { exceptions: [{ type: 'AuthError', value: 'login failed for https://bob:s3cret@db.internal/x with Bearer eyJhbGciOiJIUzI1NiJ9.e30.x' }] })]);
    await drain(ctx);
    const issue = (await issues()).data[0];
    const ev = (await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/events`)).json().data[0];
    const raw = JSON.stringify(ev);
    for (const secret of ['hunter2', 'abc123', 'xyz', 'abcdefghijk', 's3cret', 'eyJhbGciOiJIUzI1NiJ9']) expect(raw).not.toContain(secret);
    expect(ev.attributes).toMatchObject({ orderId: 'A-1', password: '[Filtered]' });
    expect(ev.data.request.url).toBe('https://shop.test/pay?api_key=[Filtered]&step=2');
    expect(ev.data.breadcrumbs[0].data).toEqual({ authorization: '[Filtered]', status: 402 });
    expect(ev.traceId).toBe('trace-1');
  });

  it('supports the issue workflow: assign, comment, resolve, regression, ignore', async () => {
    await send([errorEvent({ timestamp: new Date(Date.now() - 60_000).toISOString() })]);
    await drain(ctx);
    const id = (await issues()).data[0].id;
    const patch = (body: unknown) => call(ctx, s, 'PATCH', `/api/v1/issues/${id}`, body);

    expect((await patch({ assigneeId: s.userId })).json().data.assignee.id).toBe(s.userId);
    expect((await call(ctx, s, 'POST', `/api/v1/issues/${id}/comments`, { text: 'Looking into it' })).statusCode).toBe(201);
    expect((await patch({ status: 'resolved' })).json().data).toMatchObject({ status: 'resolved' });
    expect((await issues('?status=unresolved')).data).toHaveLength(0);
    expect((await issues('?assignee=me')).data).toHaveLength(1);

    // An old event that arrives late does not reopen; a new one does.
    await send([errorEvent({ timestamp: new Date(Date.now() - 3_600_000).toISOString() })]);
    await drain(ctx);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${id}`)).json().data.status).toBe('resolved');
    await send([errorEvent({ release: '1.2.0' })]);
    await drain(ctx);
    const reopened = (await call(ctx, s, 'GET', `/api/v1/issues/${id}`)).json().data;
    expect(reopened).toMatchObject({ status: 'unresolved', lastRelease: '1.2.0' });
    expect(reopened.regressedAt).toBeTruthy();

    const activity = (await call(ctx, s, 'GET', `/api/v1/issues/${id}/activity`)).json().data;
    expect(activity.map((a: { kind: string }) => a.kind)).toEqual(['first_seen', 'assigned', 'comment', 'status', 'regressed']);
    expect(activity[2]).toMatchObject({ data: { text: 'Looking into it' }, user: { id: s.userId } });

    await patch({ status: 'ignored' });
    await send([errorEvent()]);
    await drain(ctx);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${id}`)).json().data.status).toBe('ignored');
    expect((await patch({ assigneeId: randomUUID() })).statusCode).toBe(400);
  });

  it('resolves in the next release, ignores for a number of events, and merges issues (ADR 0043)', async () => {
    const other = (type: string, release = '1.0.0') =>
      errorEvent({ release }, { exceptions: [{ type, value: 'boom', stacktrace: { frames: frames(`fn${type}`, 20) } }] });
    await send([errorEvent({ timestamp: new Date(Date.now() - 60_000).toISOString() }), other('RefundError'), other('VoidError')]);
    await drain(ctx);
    const byType = new Map<string, string>((await issues()).data.map((i: { exceptionType: string; id: string }) => [i.exceptionType, i.id]));
    const card = byType.get('CardDeclinedError')!;
    const patch = (id: string, body: unknown) => call(ctx, s, 'PATCH', `/api/v1/issues/${id}`, body);

    // Resolve in the next release: 1.0.0 keeps sending it, 1.1.0 brings it back.
    expect((await patch(card, { inNextRelease: true })).statusCode).toBe(400);
    expect((await patch(card, { status: 'resolved', inNextRelease: true })).json().data).toMatchObject({ status: 'resolved', resolvedInNextRelease: true });
    await send([errorEvent()]);
    await drain(ctx);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${card}`)).json().data.status).toBe('resolved');
    await send([errorEvent({ release: '1.1.0' })]);
    await drain(ctx);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${card}`)).json().data).toMatchObject({ status: 'unresolved', resolvedInNextRelease: false });

    // Without release information it cannot be resolved in the next release.
    await send([errorEvent({ release: undefined }, { exceptions: [{ type: 'NoReleaseError', value: 'x', stacktrace: { frames: frames('nr', 30) } }] })]);
    await drain(ctx);
    const noRelease = (await issues('?q=NoReleaseError')).data[0].id;
    const nr = await patch(noRelease, { status: 'resolved', inNextRelease: true });
    expect(nr.statusCode).toBe(400);
    expect(nr.json().error.message).toMatch(/no release information/);

    // Ignore for 2 more events.
    const refund = byType.get('RefundError')!;
    expect((await patch(refund, { status: 'unresolved', ignoreForEvents: 2 })).statusCode).toBe(400);
    expect((await patch(refund, { status: 'ignored', ignoreUntil: new Date(Date.now() - 1000).toISOString() })).statusCode).toBe(400);
    expect((await patch(refund, { status: 'ignored', ignoreForEvents: 2 })).json().data).toMatchObject({ status: 'ignored', ignoreUntilTimesSeen: 3 });
    await send([other('RefundError')]);
    await drain(ctx);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${refund}`)).json().data.status).toBe('ignored');
    await send([other('RefundError')]);
    await drain(ctx);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${refund}`)).json().data.status).toBe('unresolved');
    const act = (await call(ctx, s, 'GET', `/api/v1/issues/${refund}/activity`)).json().data;
    expect(act.at(-1)).toMatchObject({ kind: 'unignored', data: { reason: 'count' } });
    expect(act.at(-2)).toMatchObject({ kind: 'status', data: { to: 'ignored', forEvents: 2 } });

    // Merge VoidError into RefundError.
    const voidId = byType.get('VoidError')!;
    const merge = (body: unknown, as = s) => call(ctx, as, 'POST', `/api/v1/projects/${project}/issues/merge`, body);
    expect((await merge({ into: refund, issueIds: [refund] })).statusCode).toBe(400);
    expect((await merge({ into: refund, issueIds: [randomUUID()] })).statusCode).toBe(404);
    const merged = await merge({ into: refund, issueIds: [voidId] });
    expect(merged.statusCode, merged.body).toBe(200);
    expect(merged.json().data).toMatchObject({ id: refund, timesSeen: 4 });
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${voidId}`)).json().data).toMatchObject({ status: 'merged', mergedInto: refund });
    expect((await issues()).data.map((i: { id: string }) => i.id)).not.toContain(voidId);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${refund}/events?limit=100`)).json().data).toHaveLength(4);
    expect((await patch(voidId, { status: 'resolved' })).statusCode).toBe(404);
    // Another project's issue cannot be merged in.
    const project2 = await createProject(ctx, s, s.orgId, 'Other');
    const t2 = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project2 })).token;
    await ingest(ctx, t2, [errorEvent()], { path: 'errors' });
    await drain(ctx);
    const foreign = (await call(ctx, s, 'GET', `/api/v1/projects/${project2}/issues`)).json().data[0].id;
    expect((await merge({ into: refund, issueIds: [foreign] })).statusCode).toBe(404);
    const audit = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/audit-logs`)).json().data;
    expect(audit.find((a: { action: string }) => a.action === 'issue.merged')).toMatchObject({ metadata: { issueIds: [voidId] } });
  });

  it('assigns new issues by ownership rules (ADR 0044)', async () => {
    const owners = (rules: unknown[], as = s) => call(ctx, as, 'PUT', `/api/v1/projects/${project}/issue-owners`, { rules });
    const dev = await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'dev@example.com', name: 'Dev', password: PASSWORD, role: 'DEVELOPER' });
    expect(dev.statusCode, dev.body).toBe(201);
    const devId = dev.json().data.userId as string;
    expect((await owners([{ matchOn: 'path', pattern: 'x', assigneeId: randomUUID() }])).statusCode).toBe(400);
    expect((await owners([{ matchOn: 'nope', pattern: 'x', assigneeId: devId }])).statusCode).toBe(400);
    expect((await owners([{ matchOn: 'path', pattern: 'x', assigneeId: devId }], await login(ctx, 'dev@example.com'))).statusCode).toBe(403);
    const set = await owners([
      { matchOn: 'service', pattern: 'billing-*', assigneeId: s.userId },
      { matchOn: 'path', pattern: 'app/dist/**', assigneeId: devId },
    ]);
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().data.map((r: { assignee: { email: string } }) => r.assignee.email)).toEqual(['admin@example.com', 'dev@example.com']);
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${project}/issue-owners`)).json().data).toHaveLength(2);

    // payments.js is under app/dist (second rule); the billing service matches the first rule first.
    await send([errorEvent(), errorEvent({ service: 'billing-worker' }, { exceptions: [{ type: 'LedgerError', value: 'x', stacktrace: { frames: frames('post', 40) } }] })]);
    await send([errorEvent({ service: 'web' }, { exceptions: [{ type: 'OtherError', value: 'x', stacktrace: { frames: [{ filename: 'lib/other.js', function: 'f', lineno: 1, in_app: true }] } }] })]);
    await drain(ctx);
    const list = (await issues()).data as { exceptionType: string; id: string; assignee: { id: string } | null }[];
    const by = (t: string) => list.find((i) => i.exceptionType === t)!;
    expect(by('CardDeclinedError').assignee?.id).toBe(devId);
    expect(by('LedgerError').assignee?.id).toBe(s.userId);
    expect(by('OtherError').assignee).toBeNull();
    const act = (await call(ctx, s, 'GET', `/api/v1/issues/${by('CardDeclinedError').id}/activity`)).json().data;
    expect(act.find((a: { kind: string }) => a.kind === 'assigned')).toMatchObject({ user: null, data: { assigneeId: devId, reason: 'Ownership rule: path app/dist/**' } });

    // Rules apply to new issues only; existing issues keep their assignee.
    await owners([{ matchOn: 'type', pattern: '*', assigneeId: s.userId }]);
    await send([errorEvent()]);
    await drain(ctx);
    expect(((await issues()).data as typeof list).find((i) => i.exceptionType === 'CardDeclinedError')!.assignee?.id).toBe(devId);
    // A member who leaves is skipped.
    await owners([{ matchOn: 'type', pattern: '*', assigneeId: devId }]);
    expect((await call(ctx, s, 'DELETE', `/api/v1/organizations/${s.orgId}/members/${devId}`)).statusCode).toBe(204);
    await send([errorEvent({}, { exceptions: [{ type: 'AfterLeaveError', value: 'x', stacktrace: { frames: frames('later', 50) } }] })]);
    await drain(ctx);
    expect(((await issues()).data as typeof list).find((i) => i.exceptionType === 'AfterLeaveError')!.assignee).toBeNull();
  });

  it('rejects malformed errors per event and searches issues', async () => {
    const r = await send([{ event_type: 'ERROR', data: { exceptions: [] } }, errorEvent()]);
    expect(r.rejected).toEqual([expect.objectContaining({ index: 0, reason: expect.stringMatching(/^invalid_data/) })]);
    await drain(ctx);
    expect((await issues('?q=CardDeclinedError')).data).toHaveLength(1);
    expect((await issues('?q=nothinglikethis')).data).toHaveLength(0);
  });

  it('searches by substring, filters by environment and lists environments', async () => {
    const typed = (type: string, value: string, environment = 'production') =>
      errorEvent({ environment }, { exceptions: [{ type, value, stacktrace: { frames: frames(`fn${type}`, 30) } }] });
    await send([typed('CardDeclinedError', 'card 4242 declined'), typed('TypeError', "Cannot read properties of undefined (reading 'id')", 'staging')]);
    await drain(ctx);
    const types = async (qs: string) => (await issues(qs)).data.map((i: { exceptionType: string }) => i.exceptionType).sort();
    expect(await types('?q=TypeErr')).toEqual(['TypeError']); // a prefix
    expect(await types('?q=declined')).toEqual(['CardDeclinedError']); // inside a word, any case
    expect(await types('?q=read%20undefined')).toEqual(['TypeError']); // every word, in any order
    expect(await types('?q=payments.js')).toEqual(['CardDeclinedError', 'TypeError']); // the culprit
    expect(await types('?q=100%25')).toEqual([]); // LIKE wildcards are literal
    expect(await types('?q=_')).toEqual([]);
    expect(await types('?environment=staging')).toEqual(['TypeError']);
    const envs = await call(ctx, s, 'GET', `/api/v1/projects/${project}/issue-environments`);
    expect(envs.json()).toEqual({ data: ['production', 'staging'] });
  });

  it('breaks an issue down by tags, with browser and OS from the browser SDK (ADR 0050)', async () => {
    const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    const browserKey = (await createKey(ctx, s, { type: 'BROWSER_INGEST', projectId: project })).token;
    const browserError = (url: string, tags: Record<string, unknown>) => ({
      ...errorEvent({ attributes: undefined }, { request: { url }, tags }),
      service: undefined,
    });
    const viaBrowser = async (ua: string, events: unknown[]) => {
      const r = await ingest(ctx, browserKey, events, { path: 'errors', headers: { 'user-agent': ua } });
      expect(r.statusCode, r.body).toBe(202);
      expect(r.json().rejected ?? []).toEqual([]);
    };
    await viaBrowser(CHROME, [
      browserError('https://shop.test/cart?id=1', { plan: 'pro', region: 'eu' }),
      browserError('https://shop.test/cart?id=2#x', { plan: 'pro', count: 3 }),
    ]);
    await viaBrowser(IPHONE, [browserError('https://shop.test/checkout', { plan: 'free' })]);
    // A server SDK error says nothing about a browser.
    await send([errorEvent({ release: '1.1.0' })]);
    await drain(ctx);
    const [issue] = (await issues()).data;
    expect(issue.timesSeen).toBe(4);

    const tags = (await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/tags?period=24h`)).json().data as { key: string; total: number; values: { value: string; count: number }[] }[];
    const tag = (k: string) => tags.find((t) => t.key === k);
    expect(tags.map((t) => t.key)).toEqual(['environment', 'release', 'browser', 'os', 'device', 'url', 'service', 'tag:plan', 'tag:count', 'tag:region']);
    expect(tag('tag:count')!.values).toEqual([{ value: '3', count: 1 }]);
    expect(tag('release')).toEqual({ key: 'release', total: 4, values: [{ value: '1.0.0', count: 3 }, { value: '1.1.0', count: 1 }] });
    expect(tag('browser')).toEqual({ key: 'browser', total: 3, values: [{ value: 'Chrome', count: 2 }, { value: 'Safari', count: 1 }] });
    expect(tag('os')!.values.map((v) => v.value)).toEqual(['Windows', 'iOS']);
    expect(tag('device')!.values).toEqual([{ value: 'desktop', count: 2 }, { value: 'mobile', count: 1 }]);
    // Route when the SDK sends one, else the URL's path without query or fragment.
    expect(tag('url')!.values).toEqual([{ value: '/cart', count: 2 }, { value: '/checkout', count: 1 }, { value: '/pay', count: 1 }]);
    expect(tag('tag:plan')).toEqual({ key: 'tag:plan', total: 3, values: [{ value: 'pro', count: 2 }, { value: 'free', count: 1 }] });
    // The event shows the browser too.
    const events = (await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/events?limit=10`)).json().data as { data: { client?: unknown } }[];
    expect(events.filter((e) => e.data.client)).toHaveLength(3);
    expect(events.find((e) => e.data.client)!.data.client).toMatchObject({ browser: expect.any(String), os: expect.any(String), device: expect.any(String) });
    // Filters: events and the breakdown narrow to matching events (built-in keys, URL paths, custom tags incl. numbers).
    const ev = async (qs: string) => (await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/events?limit=10&${qs}`)).json().data as { data: { client?: { browser: string }; tags?: { plan?: string } } }[];
    expect(await ev('tag=browser=Chrome')).toHaveLength(2);
    expect((await ev('tag=browser=Chrome')).every((e) => e.data.client?.browser === 'Chrome')).toBe(true);
    expect(await ev('tag=browser=Chrome&tag=tag:plan=pro')).toHaveLength(2);
    expect(await ev('tag=browser=Safari&tag=tag:plan=pro')).toHaveLength(0);
    expect(await ev('tag=url=/cart')).toHaveLength(2);
    expect(await ev('tag=tag:count=3')).toHaveLength(1);
    expect(await ev('tag=release=1.1.0')).toHaveLength(1);
    expect(await ev('tag=environment=production&order=asc')).toHaveLength(4);
    const narrowed = (await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/tags?period=24h&tag=browser=Chrome`)).json().data as typeof tags;
    expect(narrowed.find((t) => t.key === 'browser')).toEqual({ key: 'browser', total: 2, values: [{ value: 'Chrome', count: 2 }] });
    expect(narrowed.find((t) => t.key === 'url')!.values).toEqual([{ value: '/cart', count: 2 }]);
    expect(narrowed.find((t) => t.key === 'release')!.total).toBe(2);
    for (const bad of ['tag=nope=x', 'tag=browser', 'tag=browser=', `tag=${'a=b&tag='.repeat(6)}a=b`])
      expect((await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/events?${bad}`)).statusCode, bad).toBe(400);
    // Stats follow the period too.
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}?period=24h`)).json().stats.series.length).toBeGreaterThan(0);
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}?period=1y`)).statusCode).toBe(400);
  });

  it('pages through events in both directions from any event', async () => {
    const base = Date.now() - 10 * 60_000;
    await send([0, 1, 2, 3, 4].map((i) => errorEvent({ timestamp: new Date(base + i * 1000).toISOString(), release: `r${i}` })));
    await drain(ctx);
    const id = (await issues()).data[0].id;
    type Ev = { release: string; cursor: string; eventId: string };
    const page = async (qs: string) => (await call(ctx, s, 'GET', `/api/v1/issues/${id}/events?${qs}`)).json() as { data: Ev[]; nextCursor: string | null };
    expect((await page('limit=5')).data.map((e) => e.release)).toEqual(['r4', 'r3', 'r2', 'r1', 'r0']);
    const oldest = await page('limit=2&order=asc');
    expect(oldest.data.map((e) => e.release)).toEqual(['r0', 'r1']);
    expect((await page(`limit=5&order=asc&cursor=${oldest.nextCursor}`)).data.map((e) => e.release)).toEqual(['r2', 'r3', 'r4']);
    // From one event (opened by id): the one before and the one after.
    const middle = (await page('limit=5')).data[2]!;
    const opened = (await call(ctx, s, 'GET', `/api/v1/issues/${id}/events/${middle.eventId}`)).json().data as Ev;
    expect(opened.cursor).toBe(middle.cursor);
    expect((await page(`limit=1&cursor=${opened.cursor}`)).data[0]!.release).toBe('r1');
    expect((await page(`limit=1&order=asc&cursor=${opened.cursor}`)).data[0]!.release).toBe('r3');
    const last = await page(`limit=1&order=asc&cursor=${(await page('limit=1')).data[0]!.cursor}`);
    expect(last).toEqual({ data: [], nextCursor: null });
  });

  it('changes the status and assignee of many issues at once', async () => {
    const typed = (type: string, release: string | null = '1.0.0') =>
      errorEvent({ release: release ?? undefined }, { exceptions: [{ type, value: 'x', stacktrace: { frames: frames(`fn${type}`, 60) } }] });
    const sent = await send([typed('AError'), typed('BError'), typed('CError', null)]);
    expect(sent.rejected ?? []).toEqual([]);
    await drain(ctx);
    const ids = new Map<string, string>((await issues()).data.map((i: { exceptionType: string; id: string }) => [i.exceptionType, i.id]));
    const all = [...ids.values()];
    const bulk = (body: unknown, as = s) => call(ctx, as, 'POST', `/api/v1/projects/${project}/issues/bulk`, body);

    expect((await bulk({ issueIds: all })).statusCode).toBe(400); // nothing to change
    expect((await bulk({ issueIds: all, inNextRelease: true })).statusCode).toBe(400);
    expect((await bulk({ issueIds: all, assigneeId: randomUUID() })).statusCode).toBe(400);
    const r = await bulk({ issueIds: [...all, randomUUID()], status: 'resolved', assigneeId: s.userId });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().data).toHaveLength(3);
    expect(r.json().data.every((i: { status: string; assignee: { id: string } }) => i.status === 'resolved' && i.assignee.id === s.userId)).toBe(true);
    expect(r.json().skipped).toEqual([{ id: expect.any(String), reason: 'not found' }]);
    expect((await issues('?status=unresolved')).data).toHaveLength(0);
    const act = (await call(ctx, s, 'GET', `/api/v1/issues/${ids.get('AError')}/activity`)).json().data;
    expect(act.map((a: { kind: string }) => a.kind)).toEqual(expect.arrayContaining(['status', 'assigned']));

    // Resolve in next release: the issue without release information is skipped, the others change.
    const next = (await bulk({ issueIds: all, status: 'resolved', inNextRelease: true })).json();
    expect(next.data.map((i: { exceptionType: string }) => i.exceptionType).sort()).toEqual(['AError', 'BError']);
    expect(next.skipped).toEqual([{ id: ids.get('CError'), reason: 'no release information' }]);

    const ignored = (await bulk({ issueIds: all, status: 'ignored', ignoreUntil: new Date(Date.now() + 3_600_000).toISOString(), assigneeId: null })).json();
    expect(ignored.data.every((i: { status: string; ignoreUntil: string; assignee: null }) => i.status === 'ignored' && i.ignoreUntil && i.assignee === null)).toBe(true);

    // Another project's issue is not touched; a viewer may not change issues.
    const project2 = await createProject(ctx, s, s.orgId, 'Other');
    const t2 = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project2 })).token;
    await ingest(ctx, t2, [errorEvent()], { path: 'errors' });
    await drain(ctx);
    const foreign = (await call(ctx, s, 'GET', `/api/v1/projects/${project2}/issues`)).json().data[0].id;
    expect((await bulk({ issueIds: [foreign], status: 'resolved' })).json()).toEqual({ data: [], skipped: [{ id: foreign, reason: 'not found' }] });
    expect((await call(ctx, s, 'GET', `/api/v1/issues/${foreign}`)).json().data.status).toBe('unresolved');
    await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'viewer@example.com', name: 'V', password: PASSWORD, role: 'VIEWER' });
    expect((await bulk({ issueIds: all, status: 'unresolved' }, await login(ctx, 'viewer@example.com'))).statusCode).toBe(403);
    const audit = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/audit-logs`)).json().data;
    expect(audit.filter((a: { action: string }) => a.action === 'issue.bulk_updated')).toHaveLength(3);
  });
});
