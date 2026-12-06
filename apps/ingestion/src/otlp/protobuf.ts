/**
 * Minimal protobuf reader for the OTLP log, trace and metric export requests (opentelemetry-proto v1). Decodes into the same
 * shape as OTLP/JSON (camelCase fields, hex ids, 64-bit integers as decimal strings, enums as numbers), so one translator
 * handles both encodings. Unknown fields are skipped, as protobuf requires. Throws `ProtobufError` on malformed input.
 */
export class ProtobufError extends Error {}

/** Field kinds of the OTLP messages we read. */
type Kind = 'string' | 'bytes-hex' | 'bytes-b64' | 'bool' | 'int64' | 'uint' | 'sint32' | 'enum' | 'double' | 'fixed64' | 'sfixed64' | 'fixed32' | Msg;
interface Field { name: string; kind: Kind; repeated?: boolean }
interface Msg { fields: Record<number, Field> }

const msg = (fields: Record<number, Field>): Msg => ({ fields });
const f = (name: string, kind: Kind, repeated = false): Field => ({ name, kind, repeated });

// AnyValue / KeyValue are mutually recursive: fill in after declaration.
const AnyValue: Msg = msg({});
const KeyValue = msg({ 1: f('key', 'string'), 2: f('value', AnyValue) });
Object.assign(AnyValue.fields, {
  1: f('stringValue', 'string'),
  2: f('boolValue', 'bool'),
  3: f('intValue', 'int64'),
  4: f('doubleValue', 'double'),
  5: f('arrayValue', msg({ 1: f('values', AnyValue, true) })),
  6: f('kvlistValue', msg({ 1: f('values', KeyValue, true) })),
  7: f('bytesValue', 'bytes-b64'),
});
const Resource = msg({ 1: f('attributes', KeyValue, true), 2: f('droppedAttributesCount', 'uint') });
const Scope = msg({ 1: f('name', 'string'), 2: f('version', 'string'), 3: f('attributes', KeyValue, true) });

const LogRecord = msg({
  1: f('timeUnixNano', 'fixed64'),
  11: f('observedTimeUnixNano', 'fixed64'),
  2: f('severityNumber', 'enum'),
  3: f('severityText', 'string'),
  5: f('body', AnyValue),
  6: f('attributes', KeyValue, true),
  8: f('flags', 'fixed32'),
  9: f('traceId', 'bytes-hex'),
  10: f('spanId', 'bytes-hex'),
  12: f('eventName', 'string'),
});
export const ExportLogsServiceRequest = msg({
  1: f('resourceLogs', msg({ 1: f('resource', Resource), 2: f('scopeLogs', msg({ 1: f('scope', Scope), 2: f('logRecords', LogRecord, true) }), true) }), true),
});

const Span = msg({
  1: f('traceId', 'bytes-hex'),
  2: f('spanId', 'bytes-hex'),
  3: f('traceState', 'string'),
  4: f('parentSpanId', 'bytes-hex'),
  5: f('name', 'string'),
  6: f('kind', 'enum'),
  7: f('startTimeUnixNano', 'fixed64'),
  8: f('endTimeUnixNano', 'fixed64'),
  9: f('attributes', KeyValue, true),
  11: f('events', msg({ 1: f('timeUnixNano', 'fixed64'), 2: f('name', 'string'), 3: f('attributes', KeyValue, true) }), true),
  15: f('status', msg({ 2: f('message', 'string'), 3: f('code', 'enum') })),
  16: f('flags', 'fixed32'),
});
export const ExportTraceServiceRequest = msg({
  1: f('resourceSpans', msg({ 1: f('resource', Resource), 2: f('scopeSpans', msg({ 1: f('scope', Scope), 2: f('spans', Span, true) }), true) }), true),
});

// Metrics (opentelemetry/proto/metrics/v1). Repeated scalars (bucket counts, bounds) arrive packed.
const Exemplar = msg({});
const NumberDataPoint = msg({
  7: f('attributes', KeyValue, true),
  2: f('startTimeUnixNano', 'fixed64'),
  3: f('timeUnixNano', 'fixed64'),
  4: f('asDouble', 'double'),
  6: f('asInt', 'sfixed64'),
  5: f('exemplars', Exemplar, true),
  8: f('flags', 'uint'),
});
const HistogramDataPoint = msg({
  9: f('attributes', KeyValue, true),
  2: f('startTimeUnixNano', 'fixed64'),
  3: f('timeUnixNano', 'fixed64'),
  4: f('count', 'fixed64'),
  5: f('sum', 'double'),
  6: f('bucketCounts', 'fixed64', true),
  7: f('explicitBounds', 'double', true),
  8: f('exemplars', Exemplar, true),
  10: f('flags', 'uint'),
  11: f('min', 'double'),
  12: f('max', 'double'),
});
const Buckets = msg({ 1: f('offset', 'sint32'), 2: f('bucketCounts', 'uint', true) });
const ExponentialHistogramDataPoint = msg({
  1: f('attributes', KeyValue, true),
  2: f('startTimeUnixNano', 'fixed64'),
  3: f('timeUnixNano', 'fixed64'),
  4: f('count', 'fixed64'),
  5: f('sum', 'double'),
  6: f('scale', 'sint32'),
  7: f('zeroCount', 'fixed64'),
  8: f('positive', Buckets),
  9: f('negative', Buckets),
  10: f('flags', 'uint'),
  11: f('exemplars', Exemplar, true),
  12: f('min', 'double'),
  13: f('max', 'double'),
  14: f('zeroThreshold', 'double'),
});
const SummaryDataPoint = msg({
  7: f('attributes', KeyValue, true),
  2: f('startTimeUnixNano', 'fixed64'),
  3: f('timeUnixNano', 'fixed64'),
  4: f('count', 'fixed64'),
  5: f('sum', 'double'),
  8: f('flags', 'uint'),
});
const Metric = msg({
  1: f('name', 'string'),
  2: f('description', 'string'),
  3: f('unit', 'string'),
  5: f('gauge', msg({ 1: f('dataPoints', NumberDataPoint, true) })),
  7: f('sum', msg({ 1: f('dataPoints', NumberDataPoint, true), 2: f('aggregationTemporality', 'enum'), 3: f('isMonotonic', 'bool') })),
  9: f('histogram', msg({ 1: f('dataPoints', HistogramDataPoint, true), 2: f('aggregationTemporality', 'enum') })),
  10: f('exponentialHistogram', msg({ 1: f('dataPoints', ExponentialHistogramDataPoint, true), 2: f('aggregationTemporality', 'enum') })),
  11: f('summary', msg({ 1: f('dataPoints', SummaryDataPoint, true) })),
});
export const ExportMetricsServiceRequest = msg({
  1: f('resourceMetrics', msg({ 1: f('resource', Resource), 2: f('scopeMetrics', msg({ 1: f('scope', Scope), 2: f('metrics', Metric, true) }), true) }), true),
});

class Reader {
  pos: number;
  readonly buf: Buffer;
  readonly end: number;
  constructor(buf: Buffer, start: number, end: number) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }
  varint(): bigint {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (this.pos >= this.end) throw new ProtobufError('truncated varint');
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return result;
    }
    throw new ProtobufError('varint too long');
  }
  take(n: number): number {
    if (n < 0 || this.pos + n > this.end) throw new ProtobufError('truncated field');
    const at = this.pos;
    this.pos += n;
    return at;
  }
}

const MAX_DEPTH = 32;
const PACKED = new Set<Kind>(['fixed64', 'double', 'uint', 'sfixed64']);

/** A packed repeated scalar field (proto3 default for repeated numbers). */
function readPacked(buf: Buffer, start: number, end: number, kind: Kind): unknown[] {
  const out: unknown[] = [];
  if (kind === 'uint') {
    const r = new Reader(buf, start, end);
    while (r.pos < end) out.push(Number(BigInt.asIntN(64, r.varint())));
    return out;
  }
  if ((end - start) % 8) throw new ProtobufError('packed field length is not a multiple of 8');
  for (let at = start; at < end; at += 8)
    out.push(kind === 'double' ? buf.readDoubleLE(at) : kind === 'sfixed64' ? buf.readBigInt64LE(at).toString() : buf.readBigUInt64LE(at).toString());
  return out;
}

function readMessage(buf: Buffer, start: number, end: number, m: Msg, depth: number): Record<string, unknown> {
  if (depth > MAX_DEPTH) throw new ProtobufError('message nested too deeply');
  const out: Record<string, unknown> = {};
  const r = new Reader(buf, start, end);
  while (r.pos < end) {
    const tag = r.varint();
    const num = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    const field = m.fields[num];
    let value: unknown;
    if (wire === 0) {
      const v = r.varint();
      if (!field) continue;
      if (field.kind === 'bool') value = v !== 0n;
      else if (field.kind === 'int64') value = BigInt.asIntN(64, v).toString();
      else if (field.kind === 'uint' || field.kind === 'enum') value = Number(BigInt.asIntN(64, v));
      else if (field.kind === 'sint32') value = Number((v >> 1n) ^ -(v & 1n));
      else throw new ProtobufError(`field ${field.name}: unexpected varint`);
    } else if (wire === 1) {
      const at = r.take(8);
      if (!field) continue;
      if (field.kind === 'fixed64') value = buf.readBigUInt64LE(at).toString();
      else if (field.kind === 'sfixed64') value = buf.readBigInt64LE(at).toString();
      else if (field.kind === 'double') value = buf.readDoubleLE(at);
      else throw new ProtobufError(`field ${field.name}: unexpected 64-bit value`);
    } else if (wire === 5) {
      const at = r.take(4);
      if (!field) continue;
      if (field.kind === 'fixed32') value = buf.readUInt32LE(at);
      else throw new ProtobufError(`field ${field.name}: unexpected 32-bit value`);
    } else if (wire === 2) {
      const len = Number(r.varint());
      const at = r.take(len);
      if (!field) continue;
      if (field.kind === 'string') value = buf.toString('utf8', at, at + len);
      else if (field.kind === 'bytes-hex') value = buf.toString('hex', at, at + len);
      else if (field.kind === 'bytes-b64') value = buf.toString('base64', at, at + len);
      else if (typeof field.kind === 'object') value = readMessage(buf, at, at + len, field.kind, depth + 1);
      else if (field.repeated && PACKED.has(field.kind)) {
        ((out[field.name] ??= []) as unknown[]).push(...readPacked(buf, at, at + len, field.kind));
        continue;
      }
      else throw new ProtobufError(`field ${field.name}: unexpected length-delimited value`);
    } else {
      throw new ProtobufError(`unsupported wire type ${wire}`);
    }
    if (field.repeated) ((out[field.name] ??= []) as unknown[]).push(value);
    else out[field.name] = value;
  }
  if (r.pos !== end) throw new ProtobufError('field overruns message');
  return out;
}

export function decodeProtobuf(buf: Buffer, m: Msg): Record<string, unknown> {
  return readMessage(buf, 0, buf.length, m, 0);
}

// --- Responses (tiny, so written by hand) ---

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const lenField = (num: number, body: Buffer) => Buffer.from([...varint((num << 3) | 2), ...varint(body.length), ...body]);
const intField = (num: number, n: number) => (n ? Buffer.from([...varint(num << 3), ...varint(n)]) : Buffer.alloc(0));
const strField = (num: number, s: string) => (s ? lenField(num, Buffer.from(s, 'utf8')) : Buffer.alloc(0));

/** Export{Logs,Trace,Metrics}ServiceResponse: optional partial_success { rejected_* = 1; error_message = 2 }. */
export function encodeExportResponse(rejected: number, message: string): Buffer {
  if (!rejected && !message) return Buffer.alloc(0);
  return lenField(1, Buffer.concat([intField(1, rejected), strField(2, message)]));
}

/** google.rpc.Status { code = 1; message = 2 }. */
export function encodeStatus(code: number, message: string): Buffer {
  return Buffer.concat([intField(1, code), strField(2, message)]);
}
