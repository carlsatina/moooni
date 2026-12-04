/** White-label settings of the installation (ADR 0031); stored as the `branding` system setting. */
export interface Branding {
  productName: string;
  /** `#rrggbb`, or null for the built-in theme. */
  primaryColor: string | null;
  supportUrl: string | null;
  supportEmail: string | null;
  /** Short text on the login page (plain text). */
  loginMessage: string | null;
  /** "Powered by Moooni" in the sidebar footer. */
  showPoweredBy: boolean;
}

export const DEFAULT_BRANDING: Branding = {
  productName: 'Moooni',
  primaryColor: null,
  supportUrl: null,
  supportEmail: null,
  loginMessage: null,
  showPoweredBy: true,
};

const HEX = /^#[0-9a-fA-F]{6}$/;
const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);

/** Reads a stored value, falling back to the defaults for anything missing or invalid. */
export function parseBranding(value: unknown): Branding {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const url = str(v.supportUrl, 2048);
  return {
    productName: str(v.productName, 60) ?? DEFAULT_BRANDING.productName,
    primaryColor: typeof v.primaryColor === 'string' && HEX.test(v.primaryColor) ? v.primaryColor.toLowerCase() : null,
    supportUrl: url && /^https?:\/\//.test(url) ? url : null,
    supportEmail: str(v.supportEmail, 254),
    loginMessage: str(v.loginMessage, 500),
    showPoweredBy: typeof v.showPoweredBy === 'boolean' ? v.showPoweredBy : DEFAULT_BRANDING.showPoweredBy,
  };
}

/** Readable text color (near-black or white) on a `#rrggbb` background (WCAG relative luminance). */
export function foregroundFor(hex: string): string {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255)) as [number, number, number];
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Contrast with white (1.05 / (L + 0.05)) vs with near-black #111 (L + 0.05) / 0.0555.
  return 1.05 / (L + 0.05) >= (L + 0.05) / 0.0555 ? '#ffffff' : '#111111';
}
