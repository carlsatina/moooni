import { describe, expect, it } from 'vitest';
import { DEFAULT_BRANDING, foregroundFor, parseBranding } from '../src/branding.ts';

describe('branding', () => {
  it('falls back to defaults for missing or invalid values', () => {
    expect(parseBranding(null)).toEqual(DEFAULT_BRANDING);
    expect(parseBranding({ productName: ' Acme Watch ', primaryColor: '#FF6600', supportUrl: 'javascript:alert(1)', showPoweredBy: 'no' })).toEqual({
      ...DEFAULT_BRANDING,
      productName: 'Acme Watch',
      primaryColor: '#ff6600',
    });
    expect(parseBranding({ primaryColor: 'red', productName: 'x'.repeat(61) })).toEqual(DEFAULT_BRANDING);
  });

  it('picks a readable foreground for the primary color', () => {
    expect(foregroundFor('#ffffff')).toBe('#111111');
    expect(foregroundFor('#ffcc00')).toBe('#111111');
    expect(foregroundFor('#1d4ed8')).toBe('#ffffff');
    expect(foregroundFor('#000000')).toBe('#ffffff');
  });
});
