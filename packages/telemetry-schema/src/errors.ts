import Type, { type Static } from 'typebox';

const S = (max = 256) => Type.String({ maxLength: max });
const Opt = <T extends Parameters<typeof Type.Optional>[0]>(t: T) => Type.Optional(t);

export const StackFrameSchema = Type.Object(
  {
    filename: Opt(S(1024)),
    abs_path: Opt(S(2048)),
    module: Opt(S(512)),
    function: Opt(S(512)),
    lineno: Opt(Type.Integer({ minimum: 0 })),
    colno: Opt(Type.Integer({ minimum: 0 })),
    in_app: Opt(Type.Boolean()),
    context_line: Opt(S(1024)),
    pre_context: Opt(Type.Array(S(1024), { maxItems: 10 })),
    post_context: Opt(Type.Array(S(1024), { maxItems: 10 })),
  },
  { additionalProperties: false },
);
export type StackFrame = Static<typeof StackFrameSchema>;

export const ExceptionSchema = Type.Object(
  {
    type: Type.String({ minLength: 1, maxLength: 256 }),
    value: Opt(S(8192)),
    /** Frames ordered oldest call first, the throwing frame last (same convention as Sentry). */
    stacktrace: Opt(Type.Object({ frames: Type.Array(StackFrameSchema, { maxItems: 250 }) })),
    mechanism: Opt(Type.Object({ type: S(64), handled: Opt(Type.Boolean()) }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);
export type ExceptionData = Static<typeof ExceptionSchema>;

export const BreadcrumbSchema = Type.Object(
  {
    timestamp: Opt(Type.String({ maxLength: 40 })),
    category: Opt(S(64)),
    level: Opt(S(16)),
    message: Opt(S(1024)),
    data: Opt(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);
export type Breadcrumb = Static<typeof BreadcrumbSchema>;

/** ERROR `data`. Chained causes go in `exceptions` (outermost first, at most 5). */
export const ErrorDataSchema = Type.Object(
  {
    exceptions: Type.Array(ExceptionSchema, { minItems: 1, maxItems: 5 }),
    /** Overrides grouping. "{{default}}" expands to the automatic fingerprint. */
    fingerprint: Opt(Type.Array(S(256), { minItems: 1, maxItems: 10 })),
    breadcrumbs: Opt(Type.Array(BreadcrumbSchema, { maxItems: 100 })),
    request: Opt(
      Type.Object(
        { method: Opt(S(16)), url: Opt(S(2048)), route: Opt(S(512)), status_code: Opt(Type.Integer()) },
        { additionalProperties: false },
      ),
    ),
    /** An opaque, non-personal user id chosen by the application. */
    user_id: Opt(S(256)),
    level: Opt(Type.Union([Type.Literal('warning'), Type.Literal('error'), Type.Literal('fatal')])),
    tags: Opt(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: true },
);
export type ErrorData = Static<typeof ErrorDataSchema>;

/** Names whose values are never stored, wherever they appear (attributes, breadcrumb data, query strings, tags). */
export const SENSITIVE_KEY = /pass(word|wd)?|secret|token|api[-_]?key|auth|cookie|session[-_]?id|credit|card[-_]?(number|no)|cvv|cvc|ssn|private[-_]?key/i;
export const FILTERED = '[Filtered]';

/** Server-side scrubbing applied to every error event, regardless of what the SDK already removed. */
export function scrubValue(key: string, value: unknown, depth = 0): unknown {
  if (SENSITIVE_KEY.test(key)) return FILTERED;
  if (value && typeof value === 'object' && depth < 4) {
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrubValue('', v, depth + 1));
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 64).map(([k, v]) => [k, scrubValue(k, v, depth + 1)]));
  }
  if (typeof value === 'string') return scrubText(value);
  return value;
}

/** Removes sensitive query parameters and bearer tokens / credentials embedded in free text and URLs. */
export function scrubText(s: string): string {
  return s
    .replace(/([?&;])([^=&#\s]+)=([^&#\s]*)/g, (m, sep: string, k: string) => (SENSITIVE_KEY.test(k) ? `${sep}${k}=${FILTERED}` : m))
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${FILTERED}`)
    .replace(/\b(mk_(?:pub|srv|agt|adm|ro)_)[A-Za-z0-9]{8,}/g, `$1${FILTERED}`)
    .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, `$1${FILTERED}@`);
}
