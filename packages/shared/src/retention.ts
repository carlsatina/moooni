import type { Config } from './config.ts';

/** Raw-data categories whose retention an organization or project can shorten (ADR 0027). */
export const RETENTION_CATEGORIES = ['logs', 'errors', 'traces', 'metrics', 'analytics', 'uptime'] as const;
export type RetentionCategory = (typeof RETENTION_CATEGORIES)[number];
export type RetentionDays = Record<RetentionCategory, number>;
/** Stored overrides: a category that is absent inherits (project → organization → platform). */
export type RetentionOverrides = Partial<RetentionDays>;

/** The platform's raw-data retention (RETENTION_* settings): the ceiling for every override. */
export function platformRetention(r: Config['retention']): RetentionDays {
  return { logs: r.logsDays, errors: r.errorsDays, traces: r.tracesDays, metrics: r.metricsDays, analytics: r.analyticsDays, uptime: r.uptimeDays };
}

/** Reads a stored overrides object, ignoring anything that is not a known category with a positive whole number. */
export function parseRetention(value: unknown): RetentionOverrides {
  const out: RetentionOverrides = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const c of RETENTION_CATEGORIES) {
    const v = (value as Record<string, unknown>)[c];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1) out[c] = v;
  }
  return out;
}

/** Effective retention per category: the project's override, else the organization's, capped by the platform. */
export function effectiveRetention(platform: RetentionDays, org: RetentionOverrides, project: RetentionOverrides = {}): RetentionDays {
  const out = { ...platform };
  for (const c of RETENTION_CATEGORIES) out[c] = Math.min(platform[c], project[c] ?? org[c] ?? platform[c]);
  return out;
}
