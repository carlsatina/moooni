import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { createCtx, type Ctx } from './helpers.ts';

/**
 * Funnel, journey and goal semantics checked directly on the AnalyticsStore, so the PostgreSQL self-join chain and the
 * ClickHouse array implementation are held to the same edge cases (run with TEST_STORAGE_DRIVER=clickhouse too).
 */
let ctx: Ctx;
const org = randomUUID();
const project = randomUUID();
const t0 = Date.now() - 3 * 3_600_000;
const min = 60_000;

const ev = (session: string, at: number, path: string, name?: string): NormalizedEvent =>
  ({
    eventId: randomUUID(), eventType: name ? 'CUSTOM_EVENT' : 'PAGE_VIEW', organizationId: org, projectId: project, applicationId: null,
    ts: t0 + at, receivedAt: Date.now(), severity: null, service: null, environment: null, release: null, hostId: null, containerId: null,
    sessionId: session, requestId: null, traceId: null, spanId: null, attributes: {},
    data: { visitorHash: `v-${session}`, path, ...(name ? { name } : {}) },
  }) as unknown as NormalizedEvent;

beforeAll(async () => {
  ctx = await createCtx();
  await ctx.reset();
  const events = [
    // A: enters twice; only the first entry starts the window (10 min), so /b at +25 min is outside it.
    ev('A', 0, '/a'), ev('A', 20 * min, '/a'), ev('A', 25 * min, '/b'),
    // B: /b before /a only: never reaches step 1.
    ev('B', 0, '/b'), ev('B', min, '/a'),
    // C: /a and /b at the same instant count (at or after the previous step).
    ev('C', 0, '/a'), ev('C', 0, '/b'), ev('C', 2 * min, '/c'),
    // D: /c before /b doesn't count; the later /c does.
    ev('D', 0, '/a'), ev('D', 3 * min, '/c'), ev('D', 5 * min, '/b'), ev('D', 8 * min, '/c'), ev('D', 9 * min, '/a', 'signup'),
    // E: wildcard step with LIKE metacharacters in the path.
    ev('E', 0, '/a'), ev('E', min, '/b%_x/1'),
  ];
  expect(await ctx.s.analytics.insert(events)).toBe(events.length);
  expect(await ctx.s.analytics.insert(events.slice(0, 3))).toBe(0); // idempotent
});
afterAll(() => ctx.close());

const f = () => ({ organizationId: org, projectId: project, from: new Date(t0 - min), to: new Date(t0 + 60 * min) });

describe('AnalyticsStore contract', () => {
  it('funnels start at the first entry, keep step order and the window', async () => {
    const steps = [{ type: 'path', value: '/a' }, { type: 'path', value: '/b' }, { type: 'path', value: '/c' }] as const;
    expect((await ctx.s.analytics.funnel(f(), [...steps], 10)).map((s) => s.sessions)).toEqual([5, 2, 2]); // A,B,C,D,E → C,D → C,D
    expect((await ctx.s.analytics.funnel(f(), [...steps], 60)).map((s) => s.sessions)).toEqual([5, 3, 2]); // A reaches /b
    const wild = await ctx.s.analytics.funnel(f(), [{ type: 'path', value: '/a' }, { type: 'path', value: '/b%_*' }], 10);
    expect(wild.map((s) => s.sessions)).toEqual([5, 1]); // only E: % and _ are literal
    const withEvent = await ctx.s.analytics.funnel(f(), [{ type: 'path', value: '/b' }, { type: 'event', value: 'signup' }], 30);
    expect(withEvent.map((s) => s.sessions)).toEqual([4, 1]);
  });

  it('journeys count sessions per consecutive page pair, skipping reloads', async () => {
    const j = await ctx.s.analytics.journeys(f(), 50);
    const get = (from: string, to: string) => j.find((x) => x.from === from && x.to === to)?.sessions ?? 0;
    // A gives /a → /b (its /a → /a reload is skipped), B gives /b → /a, and C's same-instant /a, /b one of the two.
    expect(get('/a', '/b') + get('/b', '/a')).toBe(3);
    expect(get('/c', '/b')).toBe(1); // D
    expect(get('/a', '/b%_x/1')).toBe(1); // E
    expect(get('/a', '/a')).toBe(0);
  });

  it('goals count converting sessions out of all sessions', async () => {
    const g = await ctx.s.analytics.goals(f(), [
      { id: 'c', type: 'PATH', value: '/c' },
      { id: 's', type: 'EVENT', value: 'signup' },
      { id: 'w', type: 'PATH', value: '/b%*' },
    ]);
    expect(g).toEqual([
      { id: 'c', sessions: 5, conversions: 2 },
      { id: 's', sessions: 5, conversions: 1 },
      { id: 'w', sessions: 5, conversions: 1 },
    ]);
  });

  it('entry and exit pages', async () => {
    const entry = await ctx.s.analytics.breakdown(f(), 'entry', 10);
    expect(entry.reduce((a, r) => a + r.sessions, 0)).toBe(5);
    expect(entry.find((r) => r.value === '/a')!.sessions).toBeGreaterThanOrEqual(3); // A, D, E (C's entry is a same-instant tie)
    const exit = await ctx.s.analytics.breakdown(f(), 'exit', 10);
    expect(Object.fromEntries(exit.map((r) => [r.value, r.sessions]))).toMatchObject({ '/b': 1, '/a': 1, '/c': 2, '/b%_x/1': 1 });
  });
});
