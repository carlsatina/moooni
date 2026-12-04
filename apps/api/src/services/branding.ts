import type { PrismaClient } from '@moooni/database';
import { foregroundFor, parseBranding, type Branding } from '@moooni/shared';

export const BRANDING_KEY = 'branding';
export const ASSET_KINDS = ['logo', 'favicon'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export interface BrandingState {
  branding: Branding;
  /** sha256 prefix per uploaded image, used as the cache-busting version in URLs. */
  assets: Partial<Record<AssetKind, { version: string; contentType: string }>>;
}

/** Branding with a short cache (other API replicas pick up changes within `ttlMs`). */
export class BrandingService {
  readonly #prisma: PrismaClient;
  readonly #ttlMs: number;
  #cached: { at: number; state: Promise<BrandingState> } | null = null;
  constructor(prisma: PrismaClient, ttlMs = 10_000) {
    this.#prisma = prisma;
    this.#ttlMs = ttlMs;
  }

  get(): Promise<BrandingState> {
    if (!this.#cached || Date.now() - this.#cached.at >= this.#ttlMs) {
      const state = this.#load();
      this.#cached = { at: Date.now(), state };
      state.catch(() => (this.#cached = null));
    }
    return this.#cached.state;
  }
  invalidate(): void {
    this.#cached = null;
  }

  async #load(): Promise<BrandingState> {
    const [setting, assets] = await Promise.all([
      this.#prisma.systemSetting.findUnique({ where: { key: BRANDING_KEY } }),
      this.#prisma.brandingAsset.findMany({ select: { kind: true, sha256: true, contentType: true } }),
    ]);
    const out: BrandingState['assets'] = {};
    for (const a of assets) if ((ASSET_KINDS as readonly string[]).includes(a.kind)) out[a.kind as AssetKind] = { version: a.sha256.slice(0, 12), contentType: a.contentType };
    return { branding: parseBranding(setting?.value), assets: out };
  }
}

export const assetUrl = (kind: AssetKind, version: string) => `/api/v1/branding/assets/${kind}?v=${version}`;

/** What the web app (and the login page, unauthenticated) needs. */
export function publicBranding(st: BrandingState) {
  return {
    ...st.branding,
    logoUrl: st.assets.logo ? assetUrl('logo', st.assets.logo.version) : null,
    faviconUrl: st.assets.favicon ? assetUrl('favicon', st.assets.favicon.version) : null,
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The web app's index.html with the brand applied before first paint: title, favicon and primary color. */
export function brandIndexHtml(html: string, st: BrandingState): string {
  let out = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(st.branding.productName)}</title>`);
  if (st.assets.favicon)
    out = out.replace(/<link rel="icon"[^>]*>/, `<link rel="icon" href="${assetUrl('favicon', st.assets.favicon.version)}" type="${esc(st.assets.favicon.contentType)}" />`);
  const c = st.branding.primaryColor;
  if (c) {
    const fg = foregroundFor(c);
    // Inline <style> is allowed by the CSP (style-src 'unsafe-inline'); the values are validated hex colors.
    out = out.replace('</head>', `<style id="brand">:root,.dark{--primary:${c};--primary-foreground:${fg};--ring:${c}}</style></head>`);
  }
  return out;
}
