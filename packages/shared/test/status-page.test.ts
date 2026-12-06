import { describe, expect, it } from 'vitest';
import { componentStatus, overallStatus, suggestStatusSlug, STATUS_SLUG_PATTERN, isReservedStatusSlug } from '../src/status-page.ts';

describe('status page statuses', () => {
  it('maps a check to a component status', () => {
    expect(componentStatus('a', 'up', true, false, [])).toBe('operational');
    expect(componentStatus('a', 'pending', true, false, [])).toBe('operational'); // not confirmed yet
    expect(componentStatus('a', 'down', true, false, [])).toBe('major_outage');
    expect(componentStatus('a', 'down', true, true, [])).toBe('maintenance');
    expect(componentStatus('a', 'paused', true, false, [])).toBe('unknown');
    expect(componentStatus('a', 'up', false, false, [])).toBe('unknown');
  });

  it('lets a notice make a component worse, never better', () => {
    expect(componentStatus('a', 'up', true, false, [{ impact: 'minor', monitorIds: [] }])).toBe('degraded');
    expect(componentStatus('a', 'up', true, false, [{ impact: 'major', monitorIds: ['a'] }])).toBe('partial_outage');
    expect(componentStatus('a', 'up', true, false, [{ impact: 'critical', monitorIds: ['b'] }])).toBe('operational');
    expect(componentStatus('a', 'down', true, false, [{ impact: 'minor', monitorIds: [] }])).toBe('major_outage');
    expect(componentStatus('a', 'up', true, false, [{ impact: 'none', monitorIds: [] }])).toBe('operational');
  });

  it('summarizes the page', () => {
    expect(overallStatus(['operational', 'operational'], [])).toBe('operational');
    expect(overallStatus([], [])).toBe('operational');
    expect(overallStatus(['operational', 'major_outage'], [])).toBe('partial_outage');
    expect(overallStatus(['major_outage', 'major_outage'], [])).toBe('major_outage');
    expect(overallStatus(['major_outage'], [])).toBe('major_outage');
    expect(overallStatus(['major_outage', 'unknown'], [])).toBe('partial_outage');
    expect(overallStatus(['maintenance', 'operational'], [])).toBe('maintenance');
    expect(overallStatus(['unknown'], [])).toBe('operational');
    // Notices: whole-service sets the level, one for some checks counts at most as partial.
    expect(overallStatus(['operational'], [{ impact: 'critical', monitorIds: [] }])).toBe('major_outage');
    expect(overallStatus(['operational', 'operational'], [{ impact: 'critical', monitorIds: ['a'] }])).toBe('partial_outage');
    expect(overallStatus(['operational'], [{ impact: 'minor', monitorIds: ['a'] }])).toBe('degraded');
  });
});

describe('status page addresses', () => {
  const re = new RegExp(STATUS_SLUG_PATTERN);
  it('accepts simple slugs only', () => {
    for (const ok of ['acme', 'acme-shop', 'a1b', 'x'.repeat(60)]) expect(re.test(ok), ok).toBe(true);
    for (const bad of ['ab', 'Acme', '-acme', 'acme-', 'ac--me', 'ac_me', 'a/b', 'x'.repeat(61), 'ac me']) expect(re.test(bad), bad).toBe(false);
  });
  it('suggests a valid slug from any project slug', () => {
    for (const p of ['shop', 'My Shop!', 'a', '', 'api', '---', 'x'.repeat(80)]) {
      const s = suggestStatusSlug(p);
      expect(re.test(s), `${p} → ${s}`).toBe(true);
      expect(isReservedStatusSlug(s)).toBe(false);
    }
    expect(suggestStatusSlug('My Shop!')).toBe('my-shop');
  });
});
