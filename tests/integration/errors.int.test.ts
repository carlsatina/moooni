import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { call, createCtx, createKey, createProject, drain, ingest, setupAdmin, type Ctx, type Session } from './helpers.ts';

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

  it('rejects malformed errors per event and searches issues', async () => {
    const r = await send([{ event_type: 'ERROR', data: { exceptions: [] } }, errorEvent()]);
    expect(r.rejected).toEqual([expect.objectContaining({ index: 0, reason: expect.stringMatching(/^invalid_data/) })]);
    await drain(ctx);
    expect((await issues('?q=CardDeclinedError')).data).toHaveLength(1);
    expect((await issues('?q=nothinglikethis')).data).toHaveLength(0);
  });
});
