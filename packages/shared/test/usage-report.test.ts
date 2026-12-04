import { describe, expect, it } from 'vitest';
import { monthRange, previousMonth, summarizeUsage, toCsv } from '../src/usage-report.ts';

describe('usage reports', () => {
  it('computes month ranges, leap years included', () => {
    expect(monthRange('2024-02')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
    expect(monthRange('2026-11')).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(monthRange('2026-13')).toBeNull();
    expect(monthRange('2026-1')).toBeNull();
    expect(previousMonth(new Date('2026-01-01T00:30:00Z'))).toBe('2025-12');
    expect(previousMonth(new Date('2026-03-31T23:00:00Z'))).toBe('2026-02');
  });

  it('summarizes by type, project and day', () => {
    const s = summarizeUsage([
      { projectId: 'a', day: '2026-11-02', eventType: 'LOG', events: 5 },
      { projectId: 'b', day: '2026-11-01', eventType: 'LOG', events: 7 },
      { projectId: 'b', day: '2026-11-02', eventType: 'ERROR', events: 1 },
    ]);
    expect(s).toEqual({
      events: 13,
      byEventType: { LOG: 12, ERROR: 1 },
      projects: [
        { projectId: 'b', events: 8, byEventType: { LOG: 7, ERROR: 1 } },
        { projectId: 'a', events: 5, byEventType: { LOG: 5 } },
      ],
      daily: [
        { day: '2026-11-01', events: 7 },
        { day: '2026-11-02', events: 6 },
      ],
    });
  });

  it('writes CSV that spreadsheets do not execute', () => {
    expect(toCsv(['a', 'b'], [['x,y', 1], ['=HYPERLINK("x")', null], ['-1', 2]])).toBe('a,b\r\n"x,y",1\r\n"\'=HYPERLINK(""x"")",\r\n\'-1,2\r\n');
  });
});
