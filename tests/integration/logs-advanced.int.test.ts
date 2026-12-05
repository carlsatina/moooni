import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NodeClient } from '@moooni/node';
import { call, createCtx, createKey, createProject, drain, ingest, login, setupAdmin, type Ctx, type Session } from './helpers.ts';

let ctx: Ctx;
let s: Session;
let project: string;
let token: string;
let base: string;
beforeAll(async () => {
  ctx = await createCtx();
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(ctx.app.server.address() as { port: number }).port}`;
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await ctx.reset();
  s = await setupAdmin(ctx);
  project = await createProject(ctx, s);
  token = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project })).token;
});

const log = (message: string, extra: Record<string, unknown> = {}) => ({ event_type: 'LOG', severity: 'INFO', service: 'api', data: { message }, ...extra });

describe('live tail (SSE)', () => {
  it('streams newly stored logs that match the filters, including ones stored late', async () => {
    await ingest(ctx, token, [log('before the stream')]);
    await drain(ctx);
    const ac = new AbortController();
    const res = await fetch(`${base}/api/v1/projects/${project}/logs/stream?q=checkout`, { headers: { cookie: s.cookie }, signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const received: string[] = [];
    const reading = (async () => {
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) break;
        buf += new TextDecoder().decode(value);
        for (const block of buf.split('\n\n').slice(0, -1)) {
          const data = /^event: logs\ndata: (.*)$/m.exec(block);
          if (data) received.push(...(JSON.parse(data[1]!) as { message: string }[]).map((l) => l.message));
        }
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      }
    })();
    await new Promise((r) => setTimeout(r, 300));
    // Received now, but stored by the worker only after a delay (queue lag): still delivered.
    await ingest(ctx, token, [log('checkout started'), log('unrelated'), log('checkout failed', { severity: 'ERROR' })]);
    await new Promise((r) => setTimeout(r, 1500));
    await drain(ctx);
    for (let i = 0; i < 30 && received.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    await reading;
    expect(received.sort()).toEqual(['checkout failed', 'checkout started']);
  }, 15_000);

  it('requires access to the project', async () => {
    const res = await fetch(`${base}/api/v1/projects/${project}/logs/stream`);
    expect(res.status).toBe(401);
  });
});

describe('export', () => {
  it('exports NDJSON and formula-safe CSV and records an audit entry', async () => {
    await ingest(ctx, token, [log('=HYPERLINK("http://evil")'), log('plain "quoted" text', { attributes: { a: 1 } })]);
    await drain(ctx);
    const nd = await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs/export`);
    expect(nd.statusCode).toBe(200);
    expect(nd.headers['content-disposition']).toMatch(/attachment; filename="logs-shop-.*\.ndjson"/);
    const lines = nd.body.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.message).sort()).toEqual(['=HYPERLINK("http://evil")', 'plain "quoted" text']);

    const csv = await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs/export?format=csv`);
    expect(csv.body.split('\n')[0]).toBe('ts,severity,service,environment,release,hostId,containerId,requestId,traceId,spanId,message,attributes');
    expect(csv.body).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv.body).toContain('"plain ""quoted"" text"');
    const audit = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/audit-logs`)).json();
    expect(audit.data.map((a: { action: string }) => a.action)).toContain('logs.exported');
  });
});

describe('saved queries', () => {
  it('are private unless shared, and only their author or a manager can delete them', async () => {
    const mine = await call(ctx, s, 'POST', `/api/v1/projects/${project}/saved-queries`, { name: 'Checkout errors', query: { q: 'checkout', severity: 'ERROR' } });
    expect(mine.statusCode).toBe(201);
    const shared = await call(ctx, s, 'POST', `/api/v1/projects/${project}/saved-queries`, { name: 'Shared', query: { range: '24h' }, shared: true });

    await call(ctx, s, 'POST', `/api/v1/organizations/${s.orgId}/members`, { email: 'dev@example.com', name: 'Dev', role: 'DEVELOPER', password: 'correct horse battery staple' });
    const dev = await login(ctx, 'dev@example.com');
    const seen = (await call(ctx, dev, 'GET', `/api/v1/projects/${project}/saved-queries`)).json().data;
    expect(seen.map((q: { name: string }) => q.name)).toEqual(['Shared']);
    expect((await call(ctx, dev, 'DELETE', `/api/v1/saved-queries/${shared.json().data.id}`)).statusCode).toBe(403);
    expect((await call(ctx, dev, 'DELETE', `/api/v1/saved-queries/${mine.json().data.id}`)).statusCode).toBe(404);
    expect((await call(ctx, s, 'DELETE', `/api/v1/saved-queries/${shared.json().data.id}`)).statusCode).toBe(204);
  });
});

describe('Node SDK end-to-end', () => {
  it('delivers errors and logs with shared request context, linking an issue to its logs', async () => {
    const client = new NodeClient({ endpoint: base, apiKey: token, service: 'checkout', release: '3.1.0', captureUnhandled: false, flushInterval: 10 });
    await client.withScope(async () => {
      client.log('INFO', 'charging card', { orderId: 'A-7' });
      try {
        throw new RangeError('amount out of range');
      } catch (e) {
        client.captureException(e);
      }
    }, { requestId: 'req-e2e', traceId: 'a'.repeat(32) });
    await client.close();
    await drain(ctx);
    const issue = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/issues`)).json().data[0];
    expect(issue).toMatchObject({ exceptionType: 'RangeError', lastRelease: '3.1.0', grouping: 'stacktrace' });
    const ev = (await call(ctx, s, 'GET', `/api/v1/issues/${issue.id}/events`)).json().data[0];
    expect(ev).toMatchObject({ requestId: 'req-e2e', traceId: 'a'.repeat(32), service: 'checkout' });
    const logs = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs?traceId=${'a'.repeat(32)}`)).json().data;
    expect(logs.map((l: { message: string }) => l.message)).toEqual(['charging card']);
  });
});

describe('full-text search plans', () => {
  it('returns the same newest-first pages for common words (time-index walk) and rare words (GIN)', async () => {
    const N = 2400;
    const STEP = 500; // 2 400 logs over 20 min, inside the default 1 h range
    // Logs are partitioned by UTC day and the plan statistics are per partition: keep all 2 400 in one partition, or
    // near midnight the rare word's share in the smaller partition crosses the threshold (CI, 00:17 UTC).
    const now = Date.now();
    const midnight = now - (now % 86_400_000);
    let t0 = now - 60_000 - N * STEP;
    if (t0 < midnight) t0 = now - midnight >= 60_000 + N * STEP ? midnight : midnight - 1000 - N * STEP;
    const events = Array.from({ length: N }, (_, i) => ({
      event_type: 'LOG',
      event_id: randomUUID(),
      timestamp: new Date(t0 + i * STEP).toISOString(),
      data: { message: `request handled ${i}${i % 600 === 0 ? ' zebra' : ''}` },
    }));
    const fast = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 10_000 })).token;
    for (let i = 0; i < N; i += 1000) expect((await ingest(ctx, fast, events.slice(i, i + 1000))).statusCode).toBe(202);
    await drain(ctx);
    if (!ctx.s.clickhouse) {
      // PostgreSQL precondition for the two plans: "handled" is a common lexeme (walk), "zebra" (4 in 2 400) is not (GIN).
      await ctx.s.pool.query('ANALYZE telemetry.logs');
      const { rows } = await ctx.s.pool.query(
        `SELECT u.e, u.f FROM pg_stats, unnest(most_common_elems::text::text[], most_common_elem_freqs) u(e, f)
         WHERE schemaname = 'telemetry' AND tablename LIKE 'logs%to_tsvector_idx' AND u.e IN ('handled', 'zebra')`,
      );
      const freq = Object.fromEntries(rows.map((r) => [r.e, Number(r.f)]));
      expect(freq.handled).toBeGreaterThanOrEqual(0.002);
      expect(freq.zebra ?? 0).toBeLessThan(0.002);
    }

    const page = async (q: string, limit: number, cursor?: string) =>
      (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs?q=${q}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)).json();
    const common1 = await page('handled', 100);
    expect(common1.data.map((l: { message: string }) => l.message.split(' ')[2])).toEqual(Array.from({ length: 100 }, (_, i) => String(N - 1 - i)));
    expect((await page('handled', 100, common1.nextCursor)).data[0].message).toMatch(new RegExp(`^request handled ${N - 101}`));

    const rare1 = await page('zebra', 2);
    expect(rare1.data.map((l: { message: string }) => l.message)).toEqual(['request handled 1800 zebra', 'request handled 1200 zebra']);
    const rare2 = await page('zebra', 2, rare1.nextCursor);
    expect(rare2.data.map((l: { message: string }) => l.message)).toEqual(['request handled 600 zebra', 'request handled 0 zebra']);
    expect(rare2.nextCursor).toBeNull();
  });
});

describe('log volume rollup', () => {
  it('serves exact histograms, services and severity counts from 5-minute slots plus raw edges', async () => {
    const now = Date.now();
    const sev = ['DEBUG', 'INFO', 'WARN', 'ERROR'];
    // 900 logs over the last 15 hours, every 60 s: services a/b/c, severities cycling.
    const events = Array.from({ length: 900 }, (_, i) => ({
      event_type: 'LOG',
      event_id: randomUUID(),
      timestamp: new Date(now - (i + 1) * 60_000 + 7_000).toISOString(),
      severity: sev[i % 4],
      service: ['a', 'b', 'c'][i % 3],
      data: { message: `m${i}` },
    }));
    const fast = (await createKey(ctx, s, { type: 'SERVER_INGEST', projectId: project, rateLimitPerSec: 10_000 })).token;
    expect((await ingest(ctx, fast, events)).statusCode).toBe(202);
    expect((await ingest(ctx, fast, events.slice(0, 100))).statusCode).toBe(202); // retried duplicates: not counted
    await drain(ctx);
    const volume = ctx.s.clickhouse
      ? Number((await (await ctx.s.clickhouse.query({ query: 'SELECT sum(n) n FROM log_volume', format: 'JSONEachRow' })).json<{ n: number }>())[0]!.n)
      : (await ctx.s.pool.query('SELECT sum(n)::int n FROM telemetry.log_volume')).rows[0].n;
    expect(volume).toBe(900);

    const from = new Date(now - 24 * 3_600_000 + 123_456).toISOString(); // edges not on slot boundaries
    const to = new Date(now).toISOString();
    const hist = async (extra = '') =>
      (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs/histogram?from=${from}&to=${to}&buckets=60${extra}`)).json();
    const total = (h: { data: { counts: Record<string, number> }[] }) => h.data.reduce((a, b) => a + Object.values(b.counts).reduce((x, y) => x + y, 0), 0);

    const all = await hist();
    expect(all.bucketSeconds).toBe(1800);
    expect(total(all)).toBe(900);
    // Every bucket matches a recount of the events sent (rollup slots + raw edges are exact).
    for (const b of all.data) {
      const start = Date.parse(b.ts);
      const expected = events.filter((e) => {
        const t = Date.parse(e.timestamp);
        return t >= start && t < start + 1_800_000;
      }).length;
      expect(Object.values(b.counts as Record<string, number>).reduce((x, y) => x + y, 0)).toBe(expected);
    }
    expect(total(await hist('&minSeverity=WARN'))).toBe(450);
    expect(total(await hist('&service=a&minSeverity=ERROR'))).toBe(75);

    const services = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs/services?from=${from}&to=${to}`)).json();
    expect(services.data).toEqual(['a', 'b', 'c']);
    const overview = (await call(ctx, s, 'GET', `/api/v1/organizations/${s.orgId}/overview`)).json();
    expect(overview.logs24hTotal).toBe(900);
    expect(overview.logs24h).toMatchObject({ DEBUG: 225, INFO: 225, WARN: 225, ERROR: 225 });
  });
});
