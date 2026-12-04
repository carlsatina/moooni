import { createHash } from 'node:crypto';
import { LIMITS } from '@moooni/telemetry-schema';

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
  /** OTLP items each envelope carries (1 for a log record; the transaction's spans for a trace segment). */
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
function nanosToMs(v: unknown): number | null {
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
function stableId(...parts: unknown[]): string {
  const h = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  // UUID version 8 (custom) with the RFC 4122 variant.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined);

/** Envelope fields taken from OTel resource attributes (semantic conventions). */
function resourceFields(resource: unknown) {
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

const clean = (o: Json): Json => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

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
        events.push(
          clean({
            event_type: 'LOG',
            event_id: stableId('log', res.service, rec.timeUnixNano, rec.observedTimeUnixNano, rec.severityNumber, message, rec.traceId, rec.spanId, recordAttrs),
            timestamp: new Date(ts).toISOString(),
            severity: severity(rec.severityNumber, rec.severityText),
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
  return { events, weights: events.map(() => 1), dropped: 0 };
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
}

const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

function httpOf(a: Record<string, unknown>) {
  const method = str(a['http.request.method'] ?? a['http.method']);
  const status = num(a['http.response.status_code'] ?? a['http.status_code']);
  const url = str(a['url.full'] ?? a['http.url']);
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
  }
  const reasons = [dropped ? `${dropped} spans without valid trace/span id or start time` : '', truncated ? `${truncated} spans over the ${MAX_SPANS}-span limit of a transaction` : ''].filter(Boolean);
  return { events, weights, dropped: dropped + truncated, dropReason: reasons.join('; ') || undefined };
}
