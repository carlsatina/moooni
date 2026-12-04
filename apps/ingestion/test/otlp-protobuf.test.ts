import { describe, expect, it } from 'vitest';
import { ExportLogsServiceRequest, ExportTraceServiceRequest, ProtobufError, decodeProtobuf, encodeExportResponse } from '../src/otlp/protobuf.ts';
import { translateTraces } from '../src/otlp/translate.ts';

const varint = (n: number) => { const o: number[] = []; while (n > 0x7f) { o.push((n & 0x7f) | 0x80); n >>>= 7; } o.push(n); return o; };
const len = (field: number, body: number[]) => [...varint((field << 3) | 2), ...varint(body.length), ...body];
const str = (field: number, s: string) => len(field, [...Buffer.from(s)]);

describe('OTLP protobuf reader (untrusted input)', () => {
  it('decodes known fields into the OTLP/JSON shape and skips unknown ones', () => {
    // resourceLogs[0].scopeLogs[0].logRecords[0] = { severityText: 'WARN', body: { stringValue: 'hi' }, unknown field 99 }
    const record = [...str(3, 'WARN'), ...len(5, str(1, 'hi')), ...str(99, 'ignored'), ...varint((98 << 3) | 0), 5];
    const buf = Buffer.from(len(1, len(2, len(2, record))));
    expect(decodeProtobuf(buf, ExportLogsServiceRequest)).toEqual({
      resourceLogs: [{ scopeLogs: [{ logRecords: [{ severityText: 'WARN', body: { stringValue: 'hi' } }] }] }],
    });
  });

  it('rejects truncated and malformed messages', () => {
    for (const bytes of [
      [0x0a, 0x05, 0x01], // length beyond the buffer
      [0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f], // huge length
      [0x08], // truncated varint
      [0x0b], // wire type 3 (groups) unsupported
      [0x0a, 0x02, 0x08], // nested message overruns its length
    ])
      expect(() => decodeProtobuf(Buffer.from(bytes), ExportTraceServiceRequest), JSON.stringify(bytes)).toThrow(ProtobufError);
  });

  it('bounds nesting depth (deeply nested AnyValue arrays)', () => {
    // body = arrayValue{ values: [ arrayValue{ ... } ] } nested 100 levels
    let v: number[] = str(1, 'leaf');
    for (let i = 0; i < 100; i++) v = len(5, len(1, v));
    const buf = Buffer.from(len(1, len(2, len(2, len(5, v)))));
    expect(() => decodeProtobuf(buf, ExportLogsServiceRequest)).toThrow('nested too deeply');
  });

  it('encodes an empty response for full success and partial_success otherwise', () => {
    expect(encodeExportResponse(0, '')).toHaveLength(0);
    expect([...encodeExportResponse(2, 'x')]).toEqual([0x0a, 0x05, 0x08, 0x02, 0x12, 0x01, 0x78]);
  });
});

describe('OTLP trace translation', () => {
  const span = (id: string, parent: string | undefined, kind: number, startMs: number) => ({
    traceId: 'a'.repeat(32), spanId: id.repeat(16), ...(parent ? { parentSpanId: parent.repeat(16) } : {}), name: `s${id}`, kind,
    startTimeUnixNano: String(BigInt(startMs) * 1_000_000n), endTimeUnixNano: String(BigInt(startMs + 10) * 1_000_000n),
  });
  const req = (...spans: object[]) => ({ resourceSpans: [{ scopeSpans: [{ spans }] }] });

  it('attaches nested internal spans to the nearest entry span and keeps parent cycles from looping', () => {
    const t = translateTraces(req(span('1', undefined, 2, 1000), span('2', '1', 1, 1001), span('3', '2', 3, 1002)));
    expect(t.events).toHaveLength(1);
    expect((t.events[0]!.data as { spans: { span_id: string }[] }).spans.map((x) => x.span_id)).toEqual(['2'.repeat(16), '3'.repeat(16)]);
    expect(t.weights).toEqual([3]);
    // 4 ↔ 5 point at each other and neither is an entry span: no hang, both become segments.
    const c = translateTraces(req(span('4', '5', 1, 1000), span('5', '4', 1, 1000)));
    expect(c.events.length).toBeGreaterThan(0);
  });

  it('caps a transaction at 1000 spans and reports the rest as dropped', () => {
    const kids = Array.from({ length: 1005 }, (_, i) => ({ ...span('1', '1', 1, 1000 + i), spanId: (i + 1).toString(16).padStart(16, '0'), parentSpanId: 'f'.repeat(16) }));
    const t = translateTraces(req({ ...span('f', undefined, 2, 999) }, ...kids));
    expect((t.events[0]!.data as { spans: unknown[] }).spans).toHaveLength(1000);
    expect(t.dropped).toBe(5);
    expect(t.dropReason).toContain('1000-span limit');
  });
});
