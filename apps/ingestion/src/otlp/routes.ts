import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { EventType, IngestRejection } from '@moooni/telemetry-schema';
import { LIMITS } from '@moooni/telemetry-schema';
import type { MetricsBuffer } from '@moooni/telemetry-storage';
import type { ResolvedKey } from '../key-resolver.ts';
import type { Denial } from '../plugin.ts';
import { ExportLogsServiceRequest, ExportMetricsServiceRequest, ExportTraceServiceRequest, ProtobufError, decodeProtobuf, encodeExportResponse, encodeStatus } from './protobuf.ts';
import { translateLogs, translateTraces, type Translated } from './translate.ts';
import { translateMetrics } from './metrics.ts';

/** The ingestion pipeline steps the OTLP routes reuse (see plugin.ts). */
export interface OtlpDeps {
  authenticate(req: FastifyRequest, reply: FastifyReply): Promise<ResolvedKey | null>;
  admit(key: ResolvedKey, n: number): Promise<Denial | null>;
  ingestEvents(
    req: FastifyRequest,
    key: ResolvedKey,
    types: ReadonlySet<EventType>,
    events: unknown[],
  ): Promise<{ accepted: number; rejected: (IngestRejection & { retryable?: boolean })[]; retryAfter?: number }>;
  metrics: MetricsBuffer;
  timed(fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

/** Most Moooni events one OTLP request may produce (the Collector's default batch is 8192 items). */
export const MAX_OTLP_EVENTS = 10_000;

// gRPC status codes used in google.rpc.Status bodies (OTLP/HTTP spec).
const INVALID_ARGUMENT = 3;
const PERMISSION_DENIED = 7;
const RESOURCE_EXHAUSTED = 8;
const UNAVAILABLE = 14;

const SIGNALS = {
  logs: { message: ExportLogsServiceRequest, translate: translateLogs, types: new Set<EventType>(['LOG', 'ERROR']), rejectedField: 'rejectedLogRecords' },
  traces: { message: ExportTraceServiceRequest, translate: translateTraces, types: new Set<EventType>(['TRANSACTION', 'ERROR']), rejectedField: 'rejectedSpans' },
  metrics: { message: ExportMetricsServiceRequest, translate: translateMetrics, types: new Set<EventType>(['METRIC']), rejectedField: 'rejectedDataPoints' },
} as const;

const isProtobuf = (req: FastifyRequest) => String(req.headers['content-type'] ?? '').startsWith('application/x-protobuf');

function otlpError(reply: FastifyReply, proto: boolean, status: number, code: number, message: string, retryAfter?: number) {
  if (retryAfter) reply.header('retry-after', String(retryAfter));
  reply.code(status);
  return proto ? reply.type('application/x-protobuf').send(encodeStatus(code, message)) : reply.send({ code, message });
}

/**
 * OTLP/HTTP receiver (ADR 0025, metrics ADR 0046): `POST /api/v1/ingest/otlp/v1/logs`, `/v1/traces` and `/v1/metrics`,
 * protobuf or JSON, gzip or not.
 * Point an SDK or the Collector at `OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>/api/v1/ingest/otlp` with header
 * `Authorization=Bearer <server ingestion key>`.
 */
export function registerOtlp(app: FastifyInstance, d: OtlpDeps): void {
  for (const [signal, s] of Object.entries(SIGNALS)) {
    app.post(
      `/api/v1/ingest/otlp/v1/${signal}`,
      d.timed(async (req, reply) => {
        const proto = isProtobuf(req);
        const key = await d.authenticate(req, reply);
        if (!key) return reply;

        let t: Translated;
        try {
          const body = proto ? decodeProtobuf(req.body as Buffer, s.message) : req.body;
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ProtobufError('body must be an export request object');
          t = s.translate(body as Record<string, unknown>);
        } catch (err) {
          d.metrics.inc('ingest.requests.bad');
          return otlpError(reply, proto, 400, INVALID_ARGUMENT, `Invalid OTLP ${signal} request: ${(err as Error).message}`);
        }
        if (t.events.length > MAX_OTLP_EVENTS) {
          d.metrics.inc('ingest.requests.too_large');
          return otlpError(reply, proto, 413, INVALID_ARGUMENT, `More than ${MAX_OTLP_EVENTS} ${signal === 'logs' ? 'log records' : signal === 'traces' ? 'transactions' : 'metric batches'} in one request; lower the exporter batch size`);
        }

        let rejectedItems = t.dropped;
        const reasons = new Set<string>(t.dropReason ? [t.dropReason] : []);
        if (t.events.length) {
          const denied = await d.admit(key, t.events.length);
          if (denied) return otlpError(reply, proto, denied.status, denied.status === 403 ? PERMISSION_DENIED : RESOURCE_EXHAUSTED, denied.message, denied.retryAfter);
          let retryAfter: number | undefined;
          for (let i = 0; i < t.events.length; i += LIMITS.maxEventsPerBatch) {
            const chunk = t.events.slice(i, i + LIMITS.maxEventsPerBatch);
            const r = await d.ingestEvents(req, key, s.types, chunk);
            if (r.retryAfter) retryAfter = Math.max(retryAfter ?? 0, r.retryAfter);
            for (const rej of r.rejected) {
              if (rej.retryable) continue;
              rejectedItems += t.weights[i + rej.index] ?? 1;
              if (reasons.size < 3) reasons.add(rej.reason);
            }
          }
          // Queue full: ask for a retry of the whole request. Event ids are derived from the OTLP data, so the part
          // that was accepted is deduplicated when it arrives again.
          if (retryAfter) return otlpError(reply, proto, 503, UNAVAILABLE, 'Ingestion is temporarily overloaded', retryAfter);
        }

        const message = rejectedItems ? [...reasons].join('; ') : '';
        reply.code(200);
        if (proto) return reply.type('application/x-protobuf').send(encodeExportResponse(rejectedItems, message));
        return reply.send(rejectedItems ? { partialSuccess: { [s.rejectedField]: String(rejectedItems), errorMessage: message } } : {});
      }),
    );
  }
}
