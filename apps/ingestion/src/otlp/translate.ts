import { createHash } from 'node:crypto';
import { LIMITS } from '@moooni/telemetry-schema';
import { toExceptions } from './stacktrace.ts';

/**
 * OTLP → Moooni envelopes (ADR 0025). Input is the OTLP/JSON shape (protobuf is decoded into the same shape). The
 * envelopes then go through the normal ingestion pipeline (validation, quotas, normalization), so OTLP data obeys
 * exactly the same rules as data from Moooni SDKs.
 */

type Json = Record<string, unknown>;
type AnyValue = Json | undefined;
interface KeyValue { key?: string; value?: AnyValue }

export interface Translated {
  /** Moooni envelopes (the `events` of an ingest batch). */
  events: Json[];
  /**
   * OTLP items each envelope carries (1 for a log record; the transaction's spans for a trace segment; 0 for an ERROR
   * derived from an exception, which is not an OTLP item of its own).
   */
  weights: number[];
  /** OTLP items dropped before the pipeline (missing ids, over limits), with a reason for partial_success. */
  dropped: number;
  dropReason?: string;
}

const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

export function anyValue(v: AnyValue): unknown {
  if (!v || typeof v !== 'object') return undefined;
  if ('stringValue' in v) return String(v.stringValue ?? '');
  if ('boolValue' in v) return Boolean(v.boolValue);
  if ('intValue' in v) {
    const n = Number(v.intValue);
    return Number.isSafeInteger(n) ? n : String(v.intValue);
  }
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('arrayValue' in v) return arr<AnyValue>((v.arrayValue as Json | undefined)?.values).map(anyValue);
  if ('kvlistValue' in v) return attrs((v.kvlistValue as Json | undefined)?.values);
  if ('bytesValue' in v) return String(v.bytesValue ?? '');
  return undefined;
}

export function attrs(kvs: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kv of arr<KeyValue>(kvs)) if (kv?.key) out[kv.key] = anyValue(kv.value);
  return out;
}

/** OTLP timestamps are nanoseconds (decimal string in JSON); 0 means unset. */
export function nanosToMs(v: unknown): number | null {
  if (v === undefined || v === null || v === '' || v === '0' || v === 0) return null;
  try {
    const ms = Number(BigInt(String(v)) / 1_000_000n);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  } catch {
    return null;
  }
}

const HEX = /^[0-9a-f]+$/;
/** Ids are hex in OTLP/JSON (and after protobuf decoding); all-zero means absent. */
function hexId(v: unknown, len: number): string | undefined {
  const s = typeof v === 'string' ? v.toLowerCase() : '';
  return s.length === len && HEX.test(s) && !/^0+$/.test(s) ? s : undefined;
}

/** Stable id for an OTLP item, so a retried export is deduplicated by event id instead of stored twice. */
export function stableId(...parts: unknown[]): string {
  const h = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  // UUID version 8 (custom) with the RFC 4122 variant.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined);

/** Envelope fields taken from OTel resource attributes (semantic conventions). */
export function resourceFields(resource: unknown) {
  const a = attrs((resource as Json | undefined)?.attributes);
  const short = (v: unknown) => (str(v) ? cut(str(v)!, LIMITS.maxShortFieldLength) : undefined);
  return {
    service: short(a['service.name']),
    environment: str(a['deployment.environment.name'] ?? a['deployment.environment']) ? cut(str(a['deployment.environment.name'] ?? a['deployment.environment'])!, 64) : undefined,
    release: str(a['service.version']) ? cut(str(a['service.version'])!, 128) : undefined,
    host_id: short(a['host.name'] ?? a['host.id']),
    container_id: short(a['container.id']),
  };
}

export const clean = (o: Json): Json => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// --- Exceptions (ADR 0041) ---

/** OTel semantic conventions for a recorded exception: on a span event named "exception", or on a log record. */
function hasException(a: Record<string, unknown>) {
  return str(a['exception.type']) !== undefined || str(a['exception.message']) !== undefined;
}

interface ExceptionSource {
  res: ReturnType<typeof resourceFields>;
  ts: number;
  attrs: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  level: 'warning' | 'error' | 'fatal';
  mechanism: 'otel.span_event' | 'otel.log';
  request?: Json;
  /** Distinguishes exceptions without a trace context (no span to tie them to). */
  fallbackId: unknown[];
}

/**
 * An ERROR envelope for a recorded exception. With a trace context the id depends only on the span and the exception,
 * so the same exception exported as a span event and as a log record (common: instrumentation records it on the span
 * and the framework logs it) is stored once.
 */
function errorEnvelope(x: ExceptionSource): Json {
  const a = x.attrs;
  const type = str(a['exception.type']);
  const message = str(a['exception.message']);
  const stack = str(a['exception.stacktrace']);
  const escaped = a['exception.escaped'];
  const exceptions = toExceptions(type, message, stack);
  exceptions[0]!.mechanism = clean({ type: x.mechanism, handled: typeof escaped === 'boolean' ? !escaped : undefined }) as { type: string; handled?: boolean };
  // Type as normalized above and the message: exporters format the stack text slightly differently.
  const id = x.traceId && x.spanId ? stableId('exception', x.traceId, x.spanId, exceptions[0]!.type, message) : stableId('exception', ...x.fallbackId);
  return clean({
    event_type: 'ERROR',
    event_id: id,
    timestamp: new Date(x.ts).toISOString(),
    severity: x.level === 'fatal' ? 'FATAL' : x.level === 'warning' ? 'WARN' : 'ERROR',
    ...x.res,
    trace_id: x.traceId,
    span_id: x.spanId,
    data: clean({ exceptions, level: x.level, request: x.request }),
  });
}

// --- Logs ---

const SEVERITY_BY_NUMBER = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const;
function severity(num: unknown, text: unknown): string {
  const n = Number(num);
  if (Number.isInteger(n) && n >= 1 && n <= 24) return SEVERITY_BY_NUMBER[Math.floor((n - 1) / 4)]!;
  const t = String(text ?? '').toUpperCase();
  if (t === 'WARNING') return 'WARN';
  if (t === 'CRITICAL' || t === 'EMERGENCY' || t === 'ALERT') return 'FATAL';
  return (SEVERITY_BY_NUMBER as readonly string[]).includes(t) ? t : 'INFO';
}

export function translateLogs(req: Json, now = Date.now()): Translated {
  const events: Json[] = [];
  const errors: Json[] = [];
  for (const rl of arr<Json>(req.resourceLogs)) {
    const res = resourceFields(rl.resource);
    for (const sl of arr<Json>(rl.scopeLogs)) {
      const scope = str((sl.scope as Json | undefined)?.name);
      for (const rec of arr<Json>(sl.logRecords)) {
        const body = anyValue(rec.body as AnyValue);
        const eventName = str(rec.eventName);
        const message =
          typeof body === 'string' && body ? body : body !== undefined && body !== '' ? JSON.stringify(body) : (eventName ?? '(no message)');
        const ts = nanosToMs(rec.timeUnixNano) ?? nanosToMs(rec.observedTimeUnixNano) ?? now;
        const recordAttrs = attrs(rec.attributes);
        if (eventName) recordAttrs['event.name'] = eventName;
        const sev = severity(rec.severityNumber, rec.severityText);
        // A warning or worse that carries an exception (e.g. ILogger.LogError(ex, …), logger.exception(…)) is also an error.
        if (hasException(recordAttrs) && (sev === 'WARN' || sev === 'ERROR' || sev === 'FATAL')) {
          errors.push(
            errorEnvelope({
              res,
              ts,
              attrs: recordAttrs,
              traceId: hexId(rec.traceId, 32),
              spanId: hexId(rec.spanId, 16),
              level: sev === 'FATAL' ? 'fatal' : sev === 'WARN' ? 'warning' : 'error',
              mechanism: 'otel.log',
              fallbackId: ['log', res.service, rec.timeUnixNano, rec.observedTimeUnixNano, message, recordAttrs],
            }),
          );
        }
        events.push(
          clean({
            event_type: 'LOG',
            event_id: stableId('log', res.service, rec.timeUnixNano, rec.observedTimeUnixNano, rec.severityNumber, message, rec.traceId, rec.spanId, recordAttrs),
            timestamp: new Date(ts).toISOString(),
            severity: sev,
            ...res,
            trace_id: hexId(rec.traceId, 32),
            span_id: hexId(rec.spanId, 16),
            attributes: recordAttrs,
            data: clean({ message, logger: scope ? cut(scope, LIMITS.maxShortFieldLength) : undefined }),
          }),
        );
      }
    }
  }
  return { events: [...events, ...errors], weights: [...events.map(() => 1), ...errors.map(() => 0)], dropped: 0 };
}

// --- Traces ---

const KIND = { INTERNAL: 1, SERVER: 2, CLIENT: 3, PRODUCER: 4, CONSUMER: 5 } as const;
const MAX_SPANS = 1000;
const MAX_MS = 86_400_000;

interface OSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  start: number;
  end: number;
  attrs: Record<string, unknown>;
  statusCode: number;
  statusMessage?: string;
  res: ReturnType<typeof resourceFields>;
  /** Span events that record an exception. */
  exceptions: { ts: number; attrs: Record<string, unknown> }[];
}

const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

function httpOf(a: Record<string, unknown>) {
  const method = str(a['http.request.method'] ?? a['http.method']);
  const status = num(a['http.response.status_code'] ?? a['http.status_code']);
  // Server spans often carry the parts only (url.scheme, server.address, url.path, url.query), not url.full.
  const path = str(a['url.path'] ?? a['http.target']);
  const host = str(a['server.address'] ?? a['http.host']);
  const port = num(a['server.port']);
  const scheme = str(a['url.scheme'] ?? a['http.scheme']) ?? 'http';
  const query = str(a['url.query']);
  const composed = path && host
    ? `${scheme}://${host}${port && !((scheme === 'http' && port === 80) || (scheme === 'https' && port === 443)) ? `:${port}` : ''}${path}${query && !path.includes('?') ? `?${query}` : ''}`
    : undefined;
  const url = str(a['url.full'] ?? a['http.url']) ?? composed;
  return { method, status, url };
}

/** Scalar attributes for span `data` (≤ 20 entries, bounded strings), as the transaction schema requires. */
function spanData(a: Record<string, unknown>): Record<string, string | number | boolean> | undefined {
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [k, v] of Object.entries(a)) {
    if (n >= 20) break;
    if (typeof v === 'number' && Number.isFinite(v)) out[cut(k, 64)] = v;
    else if (typeof v === 'boolean') out[cut(k, 64)] = v;
    else if (typeof v === 'string') out[cut(k, 64)] = cut(v, 512);
    else continue;
    n++;
  }
  return n ? out : undefined;
}

function spanOp(s: OSpan): string {
  const a = s.attrs;
  if (a['db.system.name'] ?? a['db.system']) return 'db.query';
  const http = httpOf(a);
  if (s.kind === KIND.CLIENT && http.method) return 'http.client';
  if (a['messaging.system']) return s.kind === KIND.PRODUCER ? 'queue.publish' : 'queue.process';
  if (a['rpc.system']) return s.kind === KIND.SERVER ? 'rpc.server' : 'rpc.client';
  if (s.kind === KIND.SERVER) return http.method ? 'http.server' : 'server';
  if (s.kind === KIND.CONSUMER) return 'queue.process';
  if (s.kind === KIND.CLIENT) return 'client';
  return 'function';
}

function spanStatus(s: OSpan): string {
  if (s.statusCode === 2) return 'error';
  const code = httpOf(s.attrs).status;
  if (code !== undefined && code >= 500) return 'error';
  return 'ok';
}

function description(s: OSpan): string {
  const a = s.attrs;
  const sql = str(a['db.query.text'] ?? a['db.statement']);
  if (sql) return cut(sql, 2048);
  const h = httpOf(a);
  if (h.method && h.url) return cut(`${h.method} ${h.url}`, 2048);
  return cut(s.name, 2048);
}

function transactionName(s: OSpan): string {
  const a = s.attrs;
  const h = httpOf(a);
  const route = str(a['http.route']);
  const name = s.kind === KIND.SERVER && h.method && route ? `${h.method} ${route}` : s.name || 'unknown';
  return cut(name, 512);
}

/**
 * Spans become trace segments (ADR 0016): an entry span — no parent, kind SERVER or CONSUMER, or a parent that is not in
 * this export — is a TRANSACTION; every other span is attached to its nearest entry-span ancestor as an inline span.
 */
export function translateTraces(req: Json): Translated {
  const spans: OSpan[] = [];
  let dropped = 0;
  for (const rs of arr<Json>(req.resourceSpans)) {
    const res = resourceFields(rs.resource);
    for (const ss of arr<Json>(rs.scopeSpans)) {
      for (const sp of arr<Json>(ss.spans)) {
        const traceId = hexId(sp.traceId, 32);
        const spanId = hexId(sp.spanId, 16);
        const start = nanosToMs(sp.startTimeUnixNano);
        if (!traceId || !spanId || start === null) {
          dropped++;
          continue;
        }
        const end = Math.max(start, nanosToMs(sp.endTimeUnixNano) ?? start);
        const status = (sp.status as Json | undefined) ?? {};
        spans.push({
          traceId,
          spanId,
          parentSpanId: hexId(sp.parentSpanId, 16),
          name: str(sp.name) ?? '',
          kind: Number(sp.kind ?? 0),
          start,
          end,
          attrs: attrs(sp.attributes),
          statusCode: Number(status.code ?? 0),
          statusMessage: str(status.message),
          res,
          exceptions: arr<Json>(sp.events)
            .filter((e) => str(e.name) === 'exception')
            .map((e) => ({ ts: nanosToMs(e.timeUnixNano) ?? end, attrs: attrs(e.attributes) }))
            .filter((e) => hasException(e.attrs)),
        });
      }
    }
  }

  const key = (traceId: string, spanId: string) => `${traceId}:${spanId}`;
  const byId = new Map(spans.map((s) => [key(s.traceId, s.spanId), s]));
  const isEntry = (s: OSpan) => !s.parentSpanId || s.kind === KIND.SERVER || s.kind === KIND.CONSUMER || !byId.has(key(s.traceId, s.parentSpanId));
  const children = new Map<OSpan, OSpan[]>();
  for (const s of spans) {
    if (isEntry(s)) {
      if (!children.has(s)) children.set(s, []);
      continue;
    }
    // Nearest entry ancestor (bounded walk; a parent cycle falls back to the span itself as entry).
    let p = byId.get(key(s.traceId, s.parentSpanId!))!;
    for (let i = 0; i < spans.length && !isEntry(p); i++) p = byId.get(key(p.traceId, p.parentSpanId!))!;
    const root = isEntry(p) ? p : s;
    if (!children.has(root)) children.set(root, []);
    if (root !== s) children.get(root)!.push(s);
  }

  const events: Json[] = [];
  const weights: number[] = [];
  const errors: Json[] = [];
  let truncated = 0;
  for (const [root, kids] of children) {
    kids.sort((a, b) => a.start - b.start);
    const kept = kids.slice(0, MAX_SPANS);
    truncated += kids.length - kept.length;
    const h = httpOf(root.attrs);
    const rootAttrs: Record<string, unknown> = { ...root.attrs, 'otel.span_kind': root.kind };
    if (root.statusMessage) rootAttrs['otel.status_message'] = root.statusMessage;
    if (kids.length > kept.length) rootAttrs['otel.dropped_spans'] = kids.length - kept.length;
    events.push(
      clean({
        event_type: 'TRANSACTION',
        event_id: stableId('span', root.traceId, root.spanId),
        timestamp: new Date(root.start).toISOString(),
        ...root.res,
        trace_id: root.traceId,
        span_id: root.spanId,
        attributes: rootAttrs,
        data: clean({
          name: transactionName(root),
          op: spanOp(root),
          parent_span_id: root.parentSpanId,
          duration_ms: Math.min(MAX_MS, root.end - root.start),
          status: spanStatus(root),
          http: h.method || h.status !== undefined || h.url ? clean({ method: h.method ? cut(h.method, 16) : undefined, status_code: h.status !== undefined && Number.isInteger(h.status) && h.status >= 0 && h.status <= 999 ? h.status : undefined, url: h.url ? cut(h.url, 2048) : undefined }) : undefined,
          spans: kept.length
            ? kept.map((c) =>
                clean({
                  span_id: c.spanId,
                  parent_span_id: c.parentSpanId!,
                  op: spanOp(c),
                  description: description(c),
                  start_offset_ms: Math.min(MAX_MS, Math.max(0, c.start - root.start)),
                  duration_ms: Math.min(MAX_MS, c.end - c.start),
                  status: spanStatus(c),
                  data: spanData(c.attrs),
                }),
              )
            : undefined,
        }),
      }),
    );
    weights.push(1 + kept.length);
    // Exceptions recorded on the segment's spans; the request is the segment's entry span (an HTTP server span).
    const request = root.kind === KIND.SERVER && h.method
      ? clean({ method: cut(h.method, 16), url: h.url ? cut(h.url, 2048) : undefined, route: str(root.attrs['http.route']) ? cut(str(root.attrs['http.route'])!, 512) : undefined, status_code: h.status !== undefined && Number.isInteger(h.status) ? h.status : undefined })
      : undefined;
    for (const s of [root, ...kids]) {
      for (const e of s.exceptions) {
        errors.push(
          errorEnvelope({ res: s.res, ts: e.ts, attrs: e.attrs, traceId: s.traceId, spanId: s.spanId, level: 'error', mechanism: 'otel.span_event', request, fallbackId: [] }),
        );
      }
    }
  }
  const reasons = [dropped ? `${dropped} spans without valid trace/span id or start time` : '', truncated ? `${truncated} spans over the ${MAX_SPANS}-span limit of a transaction` : ''].filter(Boolean);
  return { events: [...events, ...errors], weights: [...weights, ...errors.map(() => 0)], dropped: dropped + truncated, dropReason: reasons.join('; ') || undefined };
}
