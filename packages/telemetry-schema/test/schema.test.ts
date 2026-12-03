import { describe, expect, it } from 'vitest';
import { Compile } from 'typebox/compile';
import {
  EnvelopeSchema,
  LIMITS,
  sanitizeAttributes,
  severityFromLevel,
  SEVERITY_LEVEL,
} from '../src/index.ts';

describe('telemetry schema', () => {
  const C = Compile(EnvelopeSchema);
  it('accepts a minimal log envelope', () => {
    expect(C.Check({ event_type: 'LOG', data: { message: 'hi' } })).toBe(true);
  });
  it('rejects unknown event types and bad ids', () => {
    expect(C.Check({ event_type: 'NOPE' })).toBe(false);
    expect(C.Check({ event_type: 'LOG', event_id: 'not-a-uuid' })).toBe(false);
  });
  it('round-trips severity levels', () => {
    for (const [name, lvl] of Object.entries(SEVERITY_LEVEL)) expect(severityFromLevel(lvl)).toBe(name);
  });
  it('bounds attributes', () => {
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(sanitizeAttributes(many))).toHaveLength(LIMITS.maxAttributeKeys);
    const s = sanitizeAttributes({ long: 'x'.repeat(10_000), nested: { a: [1] }, nan: NaN, u: undefined });
    expect((s.long as string).length).toBe(LIMITS.maxAttributeValueLength);
    expect(s.nested).toBe('{"a":[1]}');
    expect(s.nan).toBeNull();
    expect(s.u).toBeNull();
  });
});
