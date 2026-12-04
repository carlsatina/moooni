import { describe, expect, it } from 'vitest';
import { effectiveRetention, parseRetention, type RetentionDays } from '../src/retention.ts';

const platform: RetentionDays = { logs: 14, errors: 30, traces: 7, metrics: 7, analytics: 90, uptime: 30 };

describe('retention overrides', () => {
  it('parses only known categories with positive whole days', () => {
    expect(parseRetention({ logs: 3, errors: 0, traces: 2.5, metrics: '4', bogus: 1 })).toEqual({ logs: 3 });
    expect(parseRetention(null)).toEqual({});
    expect(parseRetention([1])).toEqual({});
  });

  it('prefers the project, then the organization, capped by the platform', () => {
    expect(effectiveRetention(platform, {}, {})).toEqual(platform);
    expect(effectiveRetention(platform, { logs: 3, errors: 10 }, { logs: 7 })).toMatchObject({ logs: 7, errors: 10, traces: 7 });
    // A stored value above the platform (platform shortened later) is capped.
    expect(effectiveRetention(platform, { analytics: 365 })).toMatchObject({ analytics: 90 });
  });
});
