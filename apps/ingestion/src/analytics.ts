import { createHash } from 'node:crypto';
import { isbot } from 'isbot';
import { parseUserAgent, ipMatches } from '@moooni/shared';
import { sanitizeAttributes, type AnalyticsEventData, type CustomEventData, type PageViewData } from '@moooni/telemetry-schema';

/** Per-request context computed once per batch. The IP never leaves this object. */
export interface AnalyticsRequestContext {
  ip: string;
  userAgent: string;
  isBot: boolean;
  salt: string;
  country: string | undefined;
  browser: string;
  os: string;
  device: string;
}

export function buildRequestContext(ip: string, userAgent: string | undefined, salt: string, country: string | undefined): AnalyticsRequestContext {
  const ua = userAgent ?? '';
  const info = parseUserAgent(ua);
  return { ip, userAgent: ua, isBot: !ua || isbot(ua), salt, country, ...info };
}

/**
 * Cookie-free visitor id (ADR 0006): SHA-256 of a daily-rotating secret salt, the site, the IP and the user agent.
 * The same person gets a different hash tomorrow and on other sites.
 */
export function visitorHash(ctx: AnalyticsRequestContext, projectId: string, applicationId: string | null): string {
  return createHash('sha256')
    .update(`${ctx.salt}|${projectId}|${applicationId ?? ''}|${ctx.ip}|${ctx.userAgent}`)
    .digest('hex')
    .slice(0, 32);
}

function parseUrl(u: string | undefined): URL | null {
  if (!u) return null;
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

const clip = (s: string | null | undefined, n: number) => (s ? s.slice(0, n) : undefined);
const stripWww = (h: string) => h.replace(/^www\./, '');

export type EnrichResult = { ok: true; data: AnalyticsEventData } | { ok: false; reason: string };

export function enrichAnalytics(
  type: 'PAGE_VIEW' | 'CUSTOM_EVENT',
  data: PageViewData | CustomEventData,
  ctx: AnalyticsRequestContext,
  projectId: string,
  applicationId: string | null,
  excludedIps: readonly string[],
): EnrichResult {
  if (ctx.isBot) return { ok: false, reason: 'bot_filtered' };
  if (excludedIps.some((rule) => ipMatches(ctx.ip, rule))) return { ok: false, reason: 'excluded_internal_traffic' };

  const page = parseUrl(data.url);
  // Query strings are not stored (privacy); only UTM parameters are extracted from them.
  const path = clip((data.path ?? page?.pathname ?? '/').split('?')[0]!.split('#')[0] || '/', 1024)!;
  const out: AnalyticsEventData = {
    visitorHash: visitorHash(ctx, projectId, applicationId),
    path,
    browser: ctx.browser,
    os: ctx.os,
    device: ctx.device,
    ...(ctx.country ? { country: ctx.country } : {}),
  };
  if (page) {
    const q = page.searchParams;
    const utm = (k: string) => clip(q.get(k)?.trim().toLowerCase(), 200);
    const s = utm('utm_source') ?? utm('ref');
    if (s) out.utmSource = s;
    const m = utm('utm_medium');
    if (m) out.utmMedium = m;
    const c = utm('utm_campaign');
    if (c) out.utmCampaign = c;
    const t = utm('utm_term');
    if (t) out.utmTerm = t;
    const ct = utm('utm_content');
    if (ct) out.utmContent = ct;
  }
  if (type === 'PAGE_VIEW') {
    const d = data as PageViewData;
    const ref = parseUrl(d.referrer);
    if (ref && (ref.protocol === 'http:' || ref.protocol === 'https:') && (!page || stripWww(ref.hostname) !== stripWww(page.hostname)))
      out.referrerDomain = stripWww(ref.hostname).slice(0, 255);
    if (d.title) out.title = clip(d.title, 512)!;
    if (d.screen && /^\d{2,5}x\d{2,5}$/.test(d.screen)) out.screen = d.screen;
    if (d.language) out.language = clip(d.language.toLowerCase(), 35)!;
  } else {
    const d = data as CustomEventData;
    out.name = d.name;
    if (d.properties) out.properties = sanitizeAttributes(d.properties);
  }
  return { ok: true, data: out };
}
