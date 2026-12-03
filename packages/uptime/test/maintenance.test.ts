import { describe, expect, it } from 'vitest';
import { appliesTo, inMaintenance, occurrences } from '../src/index.ts';

const d = (s: string) => new Date(s);
const w = (recurrence: string, monitorIds: string[] = []) => ({
  startsAt: d('2026-12-01T02:00:00Z'),
  endsAt: d('2026-12-01T03:00:00Z'),
  recurrence,
  monitorIds,
  hostIds: [],
});

describe('maintenance windows', () => {
  it('one-off windows are clipped to the range', () => {
    expect(occurrences(w('none'), d('2026-12-01T02:30:00Z'), d('2026-12-02T00:00:00Z'))).toEqual([
      { from: d('2026-12-01T02:30:00Z'), to: d('2026-12-01T03:00:00Z') },
    ]);
    expect(occurrences(w('none'), d('2026-12-02T00:00:00Z'), d('2026-12-03T00:00:00Z'))).toEqual([]);
  });
  it('daily and weekly windows repeat from their start', () => {
    expect(occurrences(w('daily'), d('2026-12-03T00:00:00Z'), d('2026-12-05T00:00:00Z')).map((o) => o.from.toISOString())).toEqual([
      '2026-12-03T02:00:00.000Z',
      '2026-12-04T02:00:00.000Z',
    ]);
    expect(occurrences(w('weekly'), d('2026-11-01T00:00:00Z'), d('2026-12-20T00:00:00Z')).map((o) => o.from.toISOString())).toEqual([
      '2026-12-01T02:00:00.000Z',
      '2026-12-08T02:00:00.000Z',
      '2026-12-15T02:00:00.000Z',
    ]);
  });
  it('answers whether a moment is in maintenance for a target', () => {
    expect(inMaintenance([w('daily', ['m1'])], d('2026-12-09T02:59:00Z'), { monitorId: 'm1' })).toBe(true);
    expect(inMaintenance([w('daily', ['m1'])], d('2026-12-09T03:00:00Z'), { monitorId: 'm1' })).toBe(false);
    expect(inMaintenance([w('daily', ['m1'])], d('2026-12-09T02:30:00Z'), { monitorId: 'm2' })).toBe(false);
    expect(appliesTo(w('none'), { hostId: 'h' })).toBe(true); // empty lists = whole project
  });
});
