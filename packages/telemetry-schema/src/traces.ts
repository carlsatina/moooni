import Type, { type Static } from 'typebox';

/**
 * TRANSACTION events (ADR 0016): one per service segment of a trace — a server request, a page load or navigation,
 * a background job — carrying its child spans inline. The envelope's `trace_id` / `span_id` identify the segment,
 * `parent_span_id` links it to the caller's span (W3C traceparent), and `timestamp` is its start time.
 */
const Str = (max = 256) => Type.String({ maxLength: max });
const Hex16 = Type.String({ pattern: '^[0-9a-f]{16}$' });
const Ms = Type.Number({ minimum: 0, maximum: 86_400_000 });

export const SpanSchema = Type.Object({
  span_id: Hex16,
  parent_span_id: Hex16,
  /** e.g. http.client, db.query, db.sql, cache, resource.script, browser.paint, function */
  op: Type.String({ minLength: 1, maxLength: 64 }),
  description: Type.Optional(Str(2048)),
  /** Start relative to the transaction start. */
  start_offset_ms: Ms,
  duration_ms: Ms,
  status: Type.Optional(Str(32)),
  data: Type.Optional(Type.Record(Str(64), Type.Union([Str(512), Type.Number(), Type.Boolean()]), { maxProperties: 20 })),
});
export type SpanData = Static<typeof SpanSchema>;

export const TransactionDataSchema = Type.Object({
  /** Route template ("GET /users/:id") or page ("/checkout"); high-cardinality names are folded server-side. */
  name: Type.String({ minLength: 1, maxLength: 512 }),
  /** http.server | pageload | navigation | job | … */
  op: Type.String({ minLength: 1, maxLength: 64 }),
  parent_span_id: Type.Optional(Hex16),
  duration_ms: Ms,
  /** ok | error | cancelled | unknown */
  status: Type.Optional(Str(32)),
  /** Head sampling rate the SDK applied (counts are weighted by 1 / rate). */
  sample_rate: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1 })),
  http: Type.Optional(Type.Object({ method: Type.Optional(Str(16)), status_code: Type.Optional(Type.Integer({ minimum: 0, maximum: 999 })), url: Type.Optional(Str(2048)) })),
  /** Web Vitals (ms; cls unitless). */
  measurements: Type.Optional(
    Type.Object({
      lcp: Type.Optional(Ms),
      fcp: Type.Optional(Ms),
      ttfb: Type.Optional(Ms),
      inp: Type.Optional(Ms),
      cls: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
    }),
  ),
  spans: Type.Optional(Type.Array(SpanSchema, { maxItems: 1000 })),
});
export type TransactionData = Static<typeof TransactionDataSchema>;

const ID_SEGMENT = /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,}|[0-9A-Za-z_-]{24,})$/i;

/**
 * Server-side fallback for transaction names that are raw URLs: drops the query and fragment and replaces id-like
 * path segments (numbers, UUIDs, long hex or tokens) with ":id". Names that are already templates pass unchanged.
 */
export function normalizeTransactionName(name: string): string {
  const m = /^([A-Z]+ )?(.*)$/.exec(name.trim())!;
  const method = m[1] ?? '';
  let path = m[2]!;
  if (!path.startsWith('/')) return name.trim().slice(0, 512);
  path = path.split(/[?#]/)[0]!;
  const segs = path.split('/').map((s) => (s && ID_SEGMENT.test(s) ? ':id' : s));
  return `${method}${segs.join('/') || '/'}`.slice(0, 512);
}

/** W3C traceparent: 00-<32 hex trace id>-<16 hex parent span id>-<2 hex flags>. */
export function parseTraceparent(h: string | undefined | null): { traceId: string; parentSpanId: string; sampled: boolean } | null {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec((h ?? '').trim().toLowerCase());
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return null;
  return { traceId: m[1]!, parentSpanId: m[2]!, sampled: (parseInt(m[3]!, 16) & 1) === 1 };
}
