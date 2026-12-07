import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api, unwrap } from '@/lib/api';
const fetchBranding = () => unwrap(api.GET('/api/v1/branding'));

const DEFAULTS = {
  productName: 'Moooni',
  primaryColor: null as string | null,
  supportUrl: null as string | null,
  supportEmail: null as string | null,
  loginMessage: null as string | null,
  showPoweredBy: true,
  logoUrl: null as string | null,
  faviconUrl: null as string | null,
};

/** Readable text on the primary color (same rule as the server, packages/shared/src/branding.ts). */
function foregroundFor(hex: string): string {
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255)) as [number, number, number];
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (L + 0.05) >= (L + 0.05) / 0.0555 ? '#ffffff' : '#111111';
}

/** White-label branding of the installation (ADR 0031). The server also injects it into index.html. */
export type Branding = typeof DEFAULTS;

export const useBranding = defineStore('branding', () => {
  const b = ref({ ...DEFAULTS });
  const logo = computed(() => b.value.logoUrl ?? '/brand/mark.png');
  /** The Moooni wordmark (light and dark), shown instead of mark + name while the brand is the default one. */
  const wordmark = computed(() =>
    !b.value.logoUrl && b.value.productName === DEFAULTS.productName ? { light: '/brand/wordmark.png', dark: '/brand/wordmark-dark.png' } : null,
  );

  function apply() {
    document.title = b.value.productName;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon) icon.href = b.value.faviconUrl ?? '/favicon.png';
    const root = document.documentElement.style;
    for (const [k, v] of Object.entries({ '--primary': b.value.primaryColor, '--ring': b.value.primaryColor, '--primary-foreground': b.value.primaryColor ? foregroundFor(b.value.primaryColor) : null }))
      if (v) root.setProperty(k, v);
      else root.removeProperty(k);
  }
  async function load() {
    try {
      b.value = { ...DEFAULTS, ...(await fetchBranding()) };
    } catch {
      /* keep the defaults: branding must never block the app */
    }
    apply();
  }
  function set(next: Branding) {
    b.value = { ...DEFAULTS, ...next };
    apply();
  }
  return { branding: b, logo, wordmark, load, set };
});
