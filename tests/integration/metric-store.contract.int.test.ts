import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NormalizedEvent } from '@moooni/telemetry-schema';
import { createCtx, type Ctx } from './helpers.ts';

/** MetricStore behaviour shared by both engines (run with TEST_STORAGE_DRIVER=clickhouse too). */
let ctx: Ctx;
const org = randomUUID();
const project = randomUUID();
beforeAll(async () => {
  ctx = await createCtx();
  await ctx.reset();
});
afterAll(() => ctx.close());

const metric = (data: Record<string, unknown>, ts = Date.now() - 1000): NormalizedEvent =>
  ({
    eventId: randomUUID(), eventType: 'METRIC', organizationId: org, projectId: project, applicationId: null, ts, receivedAt: Date.now(),
    severity: null, service: null, environment: null, release: null, hostId: 'h1', containerId: null, sessionId: null, requestId: null,
    traceId: null, spanId: null, attributes: {}, data,
  }) as unknown as NormalizedEvent;

describe('MetricStore contract', () => {
  it('stores fractional values sent for integer fields (rounded), and each event once', async () => {
    // The protocol allows any JSON number; senders that average byte counts send fractions.
    const host = metric({
      kind: 'host', cpu: { usage_pct: 12.5, cores: 4 }, load: { l1: 0.5 },
      mem: { total: 8_000_000_000.4, used: 1_234_567.6277833, used_pct: 45.5, swap_total: 2e9, swap_used: 100_000_000.5 },
      disks: [{ used_pct: 55 }], disk_io: [], net: [], processes: 211.7, uptime_sec: 3600.2,
    });
    const ctr = metric({ kind: 'containers', containers: [{ id: 'c1', name: 'web', image: 'nginx', state: 'running', cpu_pct: 1.5, mem_used: 2048.7, mem_limit: 4096.2, mem_pct: 50, net_rx_bps: 1, net_tx_bps: 1, blk_read_bps: 0, blk_write_bps: 0, restarts: 0 }] });
    expect(await ctx.s.infraMetrics.insert([host, ctr])).toBe(2);
    expect(await ctx.s.infraMetrics.insert([host, ctr])).toBe(0); // retried batch
    const latest = (await ctx.s.infraMetrics.latestHosts({ organizationId: org, projectId: project })).get('h1');
    expect(latest).toMatchObject({ memUsed: 1_234_568, memTotal: 8_000_000_000, processes: 212, uptimeSec: 3600, cpuPct: 12.5 });
    const [c] = await ctx.s.infraMetrics.latestContainers({ organizationId: org, projectId: project }, 'h1');
    expect(c).toMatchObject({ containerId: 'c1', memUsed: 2049, memLimit: 4096 });
  });
});
