import { describe, expect, it } from 'vitest';
import { ProcessMetrics } from '../src/process-metrics.ts';

describe('process metrics', () => {
  it('samples CPU, memory, event loop, GC and handles since the previous sample', async () => {
    const out: Record<string, unknown>[] = [];
    const pm = new ProcessMetrics((d) => out.push(d), 60_000);
    pm.start();
    // Busy-loop ~60 ms and block the loop once so CPU and event-loop delay are visible.
    await new Promise((r) => setTimeout(r, 30));
    const until = Date.now() + 60;
    while (Date.now() < until) Math.sqrt(Math.random());
    await new Promise((r) => setTimeout(r, 30));
    globalThis.gc?.();
    const s = pm.sample();
    pm.stop();
    expect(out).toEqual([s]);
    expect(s).toMatchObject({ kind: 'process', runtime: 'node', runtime_version: process.versions.node, pid: process.pid });
    expect(s.cpu_pct as number).toBeGreaterThan(10);
    expect(s.rss as number).toBeGreaterThan(s.heap_used as number);
    const el = s.event_loop as { p99_ms: number; max_ms: number; utilization: number };
    expect(el.max_ms).toBeGreaterThan(40);
    expect(el.utilization).toBeGreaterThan(0);
    expect(s.gc).toMatchObject({ count: expect.any(Number), pause_ms: expect.any(Number) });
    expect(s.active_handles as number).toBeGreaterThan(0);
    // The next sample covers only the time after this one.
    const next = pm.sample();
    expect((next.gc as { count: number }).count).toBe(0);
  });
});
