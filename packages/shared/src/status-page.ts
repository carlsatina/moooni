/** Public status pages (ADR 0045): how checks and notices become the statuses a visitor sees. */

export const NOTICE_IMPACTS = ['none', 'minor', 'major', 'critical'] as const;
export type NoticeImpact = (typeof NOTICE_IMPACTS)[number];
export const NOTICE_STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export type NoticeStatus = (typeof NOTICE_STATUSES)[number];

/** From best to worst. */
export const COMPONENT_STATUSES = ['operational', 'unknown', 'maintenance', 'degraded', 'partial_outage', 'major_outage'] as const;
export type ComponentStatus = (typeof COMPONENT_STATUSES)[number];
export type OverallStatus = 'operational' | 'maintenance' | 'degraded' | 'partial_outage' | 'major_outage';

const RANK: Record<ComponentStatus, number> = { operational: 0, unknown: 0, maintenance: 1, degraded: 2, partial_outage: 3, major_outage: 4 };
const IMPACT_STATUS: Record<NoticeImpact, ComponentStatus | null> = { none: null, minor: 'degraded', major: 'partial_outage', critical: 'major_outage' };

export const worse = (a: ComponentStatus, b: ComponentStatus): ComponentStatus => (RANK[b] > RANK[a] ? b : a);

export interface ActiveNotice {
  impact: NoticeImpact;
  /** Empty: affects every component. */
  monitorIds: string[];
}

/**
 * Status of one check on the page. `monitorStatus` is the monitor's confirmed state (up | down | pending | unknown |
 * paused); an unconfirmed failure (pending) is still shown as operational, like it is for alerts. An open notice can
 * only make a component look worse than its check, never better.
 */
export function componentStatus(
  monitorId: string,
  monitorStatus: string,
  enabled: boolean,
  inMaintenance: boolean,
  notices: ActiveNotice[],
): ComponentStatus {
  let st: ComponentStatus;
  if (inMaintenance) st = 'maintenance';
  else if (!enabled || monitorStatus === 'paused' || monitorStatus === 'unknown') st = 'unknown';
  else if (monitorStatus === 'down') st = 'major_outage';
  else st = 'operational';
  for (const n of notices) {
    const s = IMPACT_STATUS[n.impact];
    if (s && (n.monitorIds.length === 0 || n.monitorIds.includes(monitorId))) st = worse(st, s);
  }
  return st;
}

/**
 * Overall status of the page: some components down = partial outage, all of them (with at least two) = major
 * outage; otherwise the worst component or open notice.
 */
export function overallStatus(components: ComponentStatus[], notices: ActiveNotice[]): OverallStatus {
  const known = components.filter((c) => c !== 'unknown');
  const down = known.filter((c) => c === 'major_outage').length;
  let st: ComponentStatus = 'operational';
  for (const c of known) st = worse(st, c === 'major_outage' ? 'partial_outage' : c);
  if (down > 0 && down === known.length && (known.length > 1 || components.length === 1)) st = 'major_outage';
  for (const n of notices) {
    const s = IMPACT_STATUS[n.impact];
    // A notice for the whole service sets the overall status directly; one for some components counts as partial.
    if (s) st = worse(st, n.monitorIds.length === 0 ? s : s === 'major_outage' ? 'partial_outage' : s);
  }
  return st === 'unknown' ? 'operational' : (st as OverallStatus);
}

/** Lower-case letters, digits and single hyphens, 3–60 characters; not one of the reserved names. */
export const STATUS_SLUG_PATTERN = '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,59}$';
const RESERVED = new Set(['api', 'admin', 'assets', 'login', 'setup', 'status', 'www', 'static', 'new', 'edit']);
export const isReservedStatusSlug = (slug: string) => RESERVED.has(slug);

/** A status page slug suggested from a project slug. */
export function suggestStatusSlug(projectSlug: string): string {
  const s = projectSlug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return s.length >= 3 && !isReservedStatusSlug(s) ? s : `${s || 'status'}-page`.slice(0, 60);
}
