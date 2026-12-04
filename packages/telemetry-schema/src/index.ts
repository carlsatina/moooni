/**
 * Moooni telemetry protocol v1 — shared contracts used by ingestion, workers and SDKs.
 * SDKs should import *types only* from this package (zero runtime cost).
 * Spec: docs/protocol/telemetry-v1.md
 */
import Type, { type Static } from 'typebox';

export const SCHEMA_VERSION = 1 as const;
export const SUPPORTED_SCHEMA_VERSIONS: readonly number[] = [1];

export const EVENT_TYPES = [
  'LOG',
  'ERROR',
  'PAGE_VIEW',
  'CUSTOM_EVENT',
  'SESSION',
  'METRIC',
  'TRANSACTION',
  'SPAN',
  'HEARTBEAT',
  'UPTIME',
  'DEPLOYMENT',
  'ALERT',
  'INCIDENT',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const SEVERITIES = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const;
export type Severity = (typeof SEVERITIES)[number];
/** Numeric severity stored in telemetry tables (sortable, compact). */
export const SEVERITY_LEVEL: Record<Severity, number> = {
  TRACE: 1,
  DEBUG: 2,
  INFO: 3,
  WARN: 4,
  ERROR: 5,
  FATAL: 6,
};
export const severityFromLevel = (level: number): Severity =>
  SEVERITIES[Math.min(Math.max(level, 1), 6) - 1]!;

/** Hard limits enforced by ingestion. Changing them is a protocol change. */
export const LIMITS = {
  maxEventsPerBatch: 1000,
  maxCompressedBodyBytes: 1024 * 1024,
  maxDecompressedBodyBytes: 5 * 1024 * 1024,
  maxMessageLength: 32 * 1024,
  maxAttributeKeys: 64,
  maxAttributeKeyLength: 128,
  maxAttributeValueLength: 2048,
  maxShortFieldLength: 256,
  /** Events with timestamps further in the future than this are clamped to the receive time. */
  maxClockSkewMs: 5 * 60 * 1000,
  /** Events older than this are rejected. */
  maxEventAgeMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/** Queue priority lanes; lower is more important and is served first / shed last. */
export const LANE = { HIGH: 0, NORMAL: 1, LOW: 2 } as const;
export type Lane = (typeof LANE)[keyof typeof LANE];
export const EVENT_LANE: Record<EventType, Lane> = {
  ERROR: LANE.HIGH,
  UPTIME: LANE.HIGH,
  HEARTBEAT: LANE.HIGH,
  ALERT: LANE.HIGH,
  INCIDENT: LANE.HIGH,
  DEPLOYMENT: LANE.HIGH,
  LOG: LANE.NORMAL,
  TRANSACTION: LANE.NORMAL,
  SPAN: LANE.NORMAL,
  METRIC: LANE.NORMAL,
  PAGE_VIEW: LANE.LOW,
  CUSTOM_EVENT: LANE.LOW,
  SESSION: LANE.LOW,
};

const Short = (opts: object = {}) => Type.String({ maxLength: LIMITS.maxShortFieldLength, ...opts });

/** Common envelope. `data` is validated separately per event_type. */
export const EnvelopeSchema = Type.Object(
  {
    schema_version: Type.Optional(Type.Integer({ minimum: 1 })),
    event_id: Type.Optional(Type.String({ format: 'uuid' })),
    /** Ignored: tenancy is derived from the ingestion credential. Kept for client convenience. */
    project_id: Type.Optional(Short()),
    application_id: Type.Optional(Type.String({ format: 'uuid' })),
    service: Type.Optional(Short()),
    environment: Type.Optional(Type.String({ maxLength: 64 })),
    event_type: Type.Enum(EVENT_TYPES),
    timestamp: Type.Optional(Type.String({ format: 'date-time' })),
    severity: Type.Optional(Type.Enum(SEVERITIES)),
    host_id: Type.Optional(Short()),
    container_id: Type.Optional(Short()),
    session_id: Type.Optional(Short()),
    request_id: Type.Optional(Short()),
    trace_id: Type.Optional(Type.String({ maxLength: 64 })),
    span_id: Type.Optional(Type.String({ maxLength: 32 })),
    release: Type.Optional(Type.String({ maxLength: 128 })),
    attributes: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: true },
);
export type Envelope = Static<typeof EnvelopeSchema>;

export const LogDataSchema = Type.Object(
  {
    message: Type.String({ minLength: 1 }),
    logger: Type.Optional(Short()),
  },
  { additionalProperties: true },
);
export type LogData = Static<typeof LogDataSchema>;

/** Request body of every /api/v1/ingest/* endpoint. Events are validated one by one (partial acceptance). */
export const IngestBatchSchema = Type.Object({
  sdk: Type.Optional(Type.Object({ name: Short(), version: Type.String({ maxLength: 32 }) })),
  events: Type.Array(Type.Unknown(), { minItems: 1, maxItems: LIMITS.maxEventsPerBatch }),
});
export type IngestBatch = Static<typeof IngestBatchSchema>;

export interface IngestRejection {
  index: number;
  reason: string;
}
export interface IngestResponse {
  accepted: number;
  rejected: IngestRejection[];
}

/** Attribute value after sanitization. Nested objects are flattened to JSON strings. */
export type AttributeValue = string | number | boolean | null;

/**
 * Server-side normalized event: tenant fields resolved from the credential, timestamps
 * in epoch milliseconds, attributes sanitized. This is what travels through the queue.
 */
export interface NormalizedEvent {
  eventId: string;
  eventType: EventType;
  organizationId: string;
  projectId: string;
  applicationId: string | null;
  ts: number;
  receivedAt: number;
  severity: number | null;
  service: string | null;
  environment: string | null;
  release: string | null;
  hostId: string | null;
  containerId: string | null;
  sessionId: string | null;
  requestId: string | null;
  traceId: string | null;
  spanId: string | null;
  attributes: Record<string, AttributeValue>;
  data: Record<string, unknown>;
}

/**
 * Bound attribute cardinality and size: at most `maxAttributeKeys` keys, truncated keys/values,
 * nested values serialized to JSON strings. Pure function, safe for SDKs to reuse.
 */
export function sanitizeAttributes(
  input: Record<string, unknown> | undefined,
): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  if (!input) return out;
  let n = 0;
  for (const [rawKey, value] of Object.entries(input)) {
    if (n >= LIMITS.maxAttributeKeys) break;
    const key = rawKey.slice(0, LIMITS.maxAttributeKeyLength);
    if (!key) continue;
    let v: AttributeValue;
    if (SENSITIVE_KEY.test(key)) v = FILTERED;
    else if (value === null || value === undefined) v = null;
    else if (typeof value === 'string') v = value.slice(0, LIMITS.maxAttributeValueLength);
    else if (typeof value === 'number') v = Number.isFinite(value) ? value : null;
    else if (typeof value === 'boolean') v = value;
    else {
      let s: string;
      try {
        s = JSON.stringify(value) ?? String(value);
      } catch {
        s = '[unserializable]';
      }
      v = s.slice(0, LIMITS.maxAttributeValueLength);
    }
    out[key] = v;
    n++;
  }
  return out;
}
export * from './analytics.ts';
import { FILTERED, SENSITIVE_KEY } from './errors.ts';
export * from './errors.ts';
export * from './infra.ts';
export * from './traces.ts';
