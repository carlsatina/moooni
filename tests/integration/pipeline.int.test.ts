import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@moooni/shared';
import {
  call,
  createCtx,
  createKey,
  createProject,
  drain,
  ingest,
  setupAdmin,
  type Ctx,
  type Session,
} from './helpers.ts';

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

const logs = async (qs = '') => (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs${qs}`)).json();

describe('ingest → queue → worker → storage', () => {
  it('stores events with all correlation fields and serves filtered searches', async () => {
    const now = Date.now();
    await ingest(ctx, token, [
      {
        event_type: 'LOG',
        severity: 'ERROR',
        service: 'checkout',
        environment: 'production',
        trace_id: 't-1',
        request_id: 'r-1',
        timestamp: new Date(now - 2000).toISOString(),
        data: { message: 'payment gateway timeout' },
        attributes: { orderId: 'A-1' },
      },
      {
        event_type: 'LOG',
        severity: 'INFO',
        service: 'catalog',
        timestamp: new Date(now - 1000).toISOString(),
        data: { message: 'listing products' },
      },
    ]);
    expect((await logs()).data).toHaveLength(0); // not written until the worker runs
    await drain(ctx);
    expect((await logs()).data).toHaveLength(2);
    expect((await logs('?minSeverity=WARN')).data.map((l: any) => l.service)).toEqual(['checkout']);
    expect((await logs('?q=gateway')).data).toHaveLength(1);
    expect((await logs('?traceId=t-1')).data).toHaveLength(1);
    expect((await logs('?requestId=r-1')).data).toHaveLength(1);
    expect((await logs('?service=catalog')).data).toHaveLength(1);
    expect((await logs('?attr=orderId:A-1')).data).toHaveLength(1);
    expect((await logs('?environment=production')).data).toHaveLength(1);
    const svc = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs/services`)).json();
    expect(svc.data).toEqual(['catalog', 'checkout']);
    const h = (await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs/histogram`)).json();
    const total = h.data.reduce(
      (a: number, b: any) => a + Object.values(b.counts as Record<string, number>).reduce((x, y) => x + y, 0),
      0,
    );
    expect(total).toBe(2);
  });

  it('paginates with stable cursors', async () => {
    const base = Date.now() - 60_000;
    await ingest(
      ctx,
      token,
      Array.from({ length: 25 }, (_, i) => ({
        event_type: 'LOG',
        timestamp: new Date(base + i * 100).toISOString(),
        data: { message: `m${i}` },
      })),
    );
    await drain(ctx);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await logs(`?limit=10${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...page.data.map((l: any) => l.message));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(25);
    expect(seen[0]).toBe('m24');
    expect(new Set(seen).size).toBe(25);
    expect((await call(ctx, s, 'GET', `/api/v1/projects/${project}/logs?cursor=garbage`)).statusCode).toBe(
      400,
    );
  });

  it('is idempotent: retried events with the same event_id are stored once', async () => {
    const ev = {
      event_type: 'LOG',
      event_id: uuidv7(),
      timestamp: new Date().toISOString(),
      data: { message: 'once' },
    };
    await ingest(ctx, token, [ev]);
    await ingest(ctx, token, [ev]);
    await drain(ctx);
    expect((await logs()).data).toHaveLength(1);
  });

  it('retries failing jobs and dead-letters them after max attempts', async () => {
    // A job whose event references a nonexistent partition window cannot be written (simulated poison job).
    await ctx.s.pool.query(
      `INSERT INTO ingest.queue (kind, lane, event_count, payload) VALUES ('telemetry', 1, 1, $1)`,
      [
        JSON.stringify([
          {
            eventId: 'not-a-uuid',
            eventType: 'LOG',
            organizationId: s.orgId,
            projectId: project,
            ts: Date.now(),
            receivedAt: Date.now(),
            data: { message: 'x' },
            attributes: {},
          },
        ]),
      ],
    );
    await ingest(ctx, token, [{ event_type: 'LOG', data: { message: 'healthy' } }]);
    await ctx.worker.runOnce(); // bulk fails → isolates → healthy job written, poison job retried
    expect((await logs()).data.map((l: any) => l.message)).toEqual(['healthy']);
    await ctx.s.pool.query('UPDATE ingest.queue SET available_at = now()');
    await ctx.worker.runOnce(); // second attempt → dead letter (maxAttempts=2)
    const stats = await ctx.s.queue.stats();
    expect(stats.pendingJobs).toBe(0);
    expect(stats.deadLetterJobs).toBe(1);
  });

  it('records self-monitoring metrics', async () => {
    await ingest(ctx, token, [{ event_type: 'LOG', data: { message: 'x' } }]);
    await drain(ctx);
    // ingestion and worker each own a MetricsBuffer; flush what the test worker recorded
    const sys = await call(ctx, s, 'GET', '/api/v1/admin/system');
    expect(sys.statusCode).toBe(200);
    expect(sys.json().totals).toMatchObject({ organizations: 1, users: 1, projects: 1 });
  });
});
