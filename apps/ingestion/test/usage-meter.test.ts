import { describe, expect, it } from 'vitest';
import type { UsageRow, UsageStore } from '@moooni/telemetry-storage';
import { createLogger } from '@moooni/shared';
import { UsageMeter, monthStart, secondsToNextMonth, utcDay } from '../src/usage-meter.ts';

/** In-memory UsageStore for the unit tests (the PG store is covered by the integration suite). */
class MemoryUsage implements UsageStore {
  rows: UsageRow[] = [];
  fail = false;
  calls = 0;
  async increment(rows: UsageRow[]) {
    if (this.fail) throw new Error('down');
    this.rows.push(...rows);
  }
  async totals(orgIds: string[], from: string, to: string) {
    this.calls++;
    if (this.fail) throw new Error('down');
    const m = new Map<string, number>();
    for (const r of this.rows) if (orgIds.includes(r.organizationId) && r.day >= from && r.day <= to) m.set(r.organizationId, (m.get(r.organizationId) ?? 0) + r.events);
    return m;
  }
  async daily() {
    return [];
  }
  async byOrganization() {
    return [];
  }
}
const logger = createLogger('test', 'silent');
const T = Date.UTC(2026, 11, 31, 23, 59, 0); // one minute before 2027

describe('usage meter', () => {
  it('computes UTC days and month boundaries', () => {
    expect(utcDay(T)).toBe('2026-12-31');
    expect(monthStart(T)).toBe('2026-12-01');
    expect(secondsToNextMonth(T)).toBe(60);
  });

  it('aggregates counts per key and flushes them in one write', async () => {
    const store = new MemoryUsage();
    const meter = new UsageMeter(store, logger);
    meter.add('o', 'p', 'LOG', 3, T);
    meter.add('o', 'p', 'LOG', 2, T);
    meter.add('o', 'p', 'ERROR', 1, T);
    meter.add('o', 'p', 'LOG', 0, T);
    await meter.flush();
    expect(store.rows).toEqual([
      { organizationId: 'o', projectId: 'p', day: '2026-12-31', eventType: 'LOG', events: 5 },
      { organizationId: 'o', projectId: 'p', day: '2026-12-31', eventType: 'ERROR', events: 1 },
    ]);
  });

  it('caches month-to-date and adds local counts to it', async () => {
    const store = new MemoryUsage();
    const meter = new UsageMeter(store, logger, { cacheMs: 10_000 });
    meter.add('o', 'p', 'LOG', 4, T - 1000);
    expect(await meter.monthToDate('o', T - 1000)).toBe(4);
    meter.add('o', 'p', 'LOG', 3, T - 500);
    expect(await meter.monthToDate('o', T - 500)).toBe(7);
    expect(store.calls).toBe(1);
    // New month: the cached December value does not apply.
    expect(await meter.monthToDate('o', T + 120_000)).toBe(0);
  });

  it('keeps counts when a flush fails, and fails open on lookups', async () => {
    const store = new MemoryUsage();
    const meter = new UsageMeter(store, logger, { cacheMs: 0 });
    meter.add('o', 'p', 'LOG', 2, T);
    expect(await meter.monthToDate('o', T)).toBe(2);
    store.fail = true;
    meter.add('o', 'p', 'LOG', 1, T);
    await expect(meter.flush()).rejects.toThrow('down');
    expect(await meter.monthToDate('o', T + 1)).toBe(3); // last known 2 + 1 local
    store.fail = false;
    await meter.flush();
    expect(store.rows.reduce((a, r) => a + r.events, 0)).toBe(3);
  });
});
