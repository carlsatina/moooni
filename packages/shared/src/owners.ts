/**
 * Issue ownership rules (ADR 0044): the first rule matching a new issue's first event assigns it.
 *
 * Patterns are case-insensitive. Without `*` a pattern matches anywhere in the value ("payments" matches
 * "src/payments/charge.ts"). With wildcards, `*` stands for any characters except `/` and `**` for anything:
 * - `path` patterns match the end of a stack frame's file path from a folder boundary (`src/payments/**` matches
 *   `/srv/app/src/payments/charge.ts`), or its module name;
 * - `url` patterns match the request's path (`/checkout/*`) or route;
 * - `type` and `service` patterns match the whole exception type or service name (`*Timeout*`).
 */
export const OWNER_MATCH = ['path', 'url', 'type', 'service'] as const;
export type OwnerMatch = (typeof OWNER_MATCH)[number];

export interface OwnerRule {
  matchOn: OwnerMatch;
  pattern: string;
  assigneeId: string;
}

/** What a rule can match, taken from an error event. */
export interface OwnerSubject {
  paths: string[];
  urls: string[];
  types: string[];
  service: string | null;
}

const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

function globBody(pattern: string): string {
  return pattern
    .split('**')
    .map((part) => part.split('*').map(escape).join('[^/]*'))
    .join('.*');
}

/** True when `pattern` (see above) matches `value` for this kind of rule. */
export function ownerPatternMatches(matchOn: OwnerMatch, pattern: string, value: string): boolean {
  const p = pattern.trim();
  if (!p || !value) return false;
  if (!p.includes('*')) return value.toLowerCase().includes(p.toLowerCase());
  const body = globBody(p);
  const source = matchOn === 'path' ? `(?:^|/)${body.replace(/^\//, '')}$` : `^${body}$`;
  return new RegExp(source, 'i').test(value);
}

/** The first matching rule, in order, or null. */
export function findOwner<R extends OwnerRule>(rules: R[], subject: OwnerSubject): R | null {
  for (const r of rules) {
    const values =
      r.matchOn === 'path' ? subject.paths : r.matchOn === 'url' ? subject.urls : r.matchOn === 'type' ? subject.types : subject.service ? [subject.service] : [];
    if (values.some((v) => ownerPatternMatches(r.matchOn, r.pattern, v))) return r;
  }
  return null;
}

/** URL path of a frame file name or request URL ("https://shop.test/assets/app.js?v=1" → "/assets/app.js"). */
export function urlPath(value: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      return new URL(value).pathname;
    } catch {
      return value;
    }
  }
  return value.split(/[?#]/)[0]!;
}

interface FrameLike { filename?: string | null; abs_path?: string | null; module?: string | null; in_app?: boolean | null }
interface ErrorLike {
  exceptions?: { type?: string | null; stacktrace?: { frames?: FrameLike[] | null } | null }[] | null;
  request?: { url?: string | null; route?: string | null } | null;
}

/** The values ownership rules look at, from an error event's data and service. In-app frames first. */
export function ownerSubject(data: ErrorLike, service: string | null): OwnerSubject {
  const frames = (data.exceptions ?? []).flatMap((e) => e.stacktrace?.frames ?? []);
  const ordered = [...frames.filter((f) => f.in_app), ...frames.filter((f) => !f.in_app)];
  const paths = new Set<string>();
  for (const f of ordered) {
    for (const v of [f.filename, f.abs_path, f.module]) if (v) paths.add(urlPath(v));
  }
  const urls = [data.request?.url ? urlPath(data.request.url) : null, data.request?.route ?? null].filter((v): v is string => !!v);
  const types = (data.exceptions ?? []).map((e) => e.type).filter((t): t is string => !!t);
  return { paths: [...paths], urls, types, service };
}
