import { Compile } from 'typebox/compile';
import {
  CustomEventDataSchema,
  EnvelopeSchema,
  ErrorDataSchema,
  HeartbeatDataSchema,
  MetricDataSchema,
  TransactionDataSchema,
  normalizeTransactionName,
  type TransactionData,
  scrubText,
  scrubValue,
  type ErrorData,
  PageViewDataSchema,
  LIMITS,
  LogDataSchema,
  SEVERITY_LEVEL,
  sanitizeAttributes,
  type EventType,
  type CustomEventData,
  type NormalizedEvent,
  type PageViewData,
} from '@moooni/telemetry-schema';
import { enrichAnalytics, type AnalyticsRequestContext } from './analytics.ts';
import { uuidv7 } from '@moooni/shared';

const envelopeValidator = Compile(EnvelopeSchema);
const dataValidators: Partial<Record<EventType, ReturnType<typeof Compile>>> = {
  LOG: Compile(LogDataSchema),
  ERROR: Compile(ErrorDataSchema),
  METRIC: Compile(MetricDataSchema),
  HEARTBEAT: Compile(HeartbeatDataSchema),
  TRANSACTION: Compile(TransactionDataSchema),
  PAGE_VIEW: Compile(PageViewDataSchema),
  CUSTOM_EVENT: Compile(CustomEventDataSchema),
};

export interface NormalizeContext {
  organizationId: string;
  projectId: string;
  /** Set when the credential is bound to one application: overrides the payload. */
  boundApplicationId: string | null;
  /** Applications that belong to the credential's project. */
  projectApplicationIds: ReadonlySet<string>;
  /** Event types this credential + endpoint may send. */
  allowedTypes: ReadonlySet<EventType>;
  /** Event types with a storage sink in this release. */
  supportedTypes: ReadonlySet<EventType>;
  now: number;
  /** Present when the batch contains analytics events. */
  analytics?: AnalyticsRequestContext;
  /** Internal-traffic exclusion rules per application id. */
  excludedIps?: ReadonlyMap<string, readonly string[]>;
  /** Browser keys: the sender's browser, OS and device from its User-Agent, added to error events as `data.client`. */
  client?: { browser: string; os: string; device: string };
}

export type NormalizeResult = { ok: true; event: NormalizedEvent } | { ok: false; reason: string };

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** Validate one raw event and turn it into the server-side representation. Pure, no I/O. */
export function normalizeEvent(raw: unknown, ctx: NormalizeContext): NormalizeResult {
  if (!envelopeValidator.Check(raw)) {
    const first = [...envelopeValidator.Errors(raw)][0];
    return {
      ok: false,
      reason: `invalid_envelope: ${first ? `${first.instancePath || '/'} ${first.message}` : 'unknown'}`,
    };
  }
  const e = raw;
  if (e.schema_version !== undefined && e.schema_version > 1)
    return { ok: false, reason: 'unsupported_schema_version' };
  if (!ctx.allowedTypes.has(e.event_type))
    return { ok: false, reason: 'event_type_not_allowed_for_key_or_endpoint' };
  if (!ctx.supportedTypes.has(e.event_type)) return { ok: false, reason: 'event_type_not_supported_yet' };

  const data = e.data ?? {};
  const dv = dataValidators[e.event_type];
  if (dv && !dv.Check(data)) {
    const first = [...dv.Errors(data)][0];
    return {
      ok: false,
      reason: `invalid_data: ${first ? `${first.instancePath || '/'} ${first.message}` : 'unknown'}`,
    };
  }

  // Infrastructure telemetry is keyed by host; application metrics from OpenTelemetry (ADR 0046) need not be.
  const otelMetric = e.event_type === 'METRIC' && (e.data as { kind?: unknown } | undefined)?.kind === 'otel';
  if ((e.event_type === 'METRIC' || e.event_type === 'HEARTBEAT') && !e.host_id && !otelMetric) return { ok: false, reason: 'host_id_required' };
  // Transactions are trace segments: W3C ids are required.
  if (e.event_type === 'TRANSACTION' && (!/^[0-9a-f]{32}$/.test(e.trace_id ?? '') || !/^[0-9a-f]{16}$/.test(e.span_id ?? '')))
    return { ok: false, reason: 'trace_ids_required' };

  let ts = ctx.now;
  if (e.timestamp) {
    const parsed = Date.parse(e.timestamp);
    if (Number.isNaN(parsed)) return { ok: false, reason: 'invalid_timestamp' };
    if (parsed < ctx.now - LIMITS.maxEventAgeMs) return { ok: false, reason: 'timestamp_too_old' };
    ts = parsed > ctx.now + LIMITS.maxClockSkewMs ? ctx.now : parsed;
  }

  let applicationId: string | null = ctx.boundApplicationId;
  if (!applicationId && e.application_id) {
    if (!ctx.projectApplicationIds.has(e.application_id)) return { ok: false, reason: 'unknown_application' };
    applicationId = e.application_id;
  }

  let normalizedData: Record<string, unknown> = data;
  if (e.event_type === 'LOG') {
    const d = data as { message: string; logger?: string };
    normalizedData = {
      message: d.message.slice(0, LIMITS.maxMessageLength),
      ...(d.logger ? { logger: d.logger } : {}),
    };
  } else if (e.event_type === 'TRANSACTION') {
    normalizedData = scrubTransaction(data as TransactionData) as unknown as Record<string, unknown>;
  } else if (e.event_type === 'ERROR') {
    normalizedData = scrubError(data as ErrorData) as unknown as Record<string, unknown>;
    if (ctx.client) normalizedData = { ...normalizedData, client: ctx.client };
  } else if (e.event_type === 'PAGE_VIEW' || e.event_type === 'CUSTOM_EVENT') {
    if (!ctx.analytics) return { ok: false, reason: 'analytics_context_missing' };
    const r = enrichAnalytics(
      e.event_type,
      data as PageViewData | CustomEventData,
      ctx.analytics,
      ctx.projectId,
      applicationId,
      (applicationId && ctx.excludedIps?.get(applicationId)) || [],
    );
    if (!r.ok) return r;
    normalizedData = r.data as unknown as Record<string, unknown>;
  }

  return {
    ok: true,
    event: {
      eventId: e.event_id?.toLowerCase() ?? uuidv7(ctx.now),
      eventType: e.event_type,
      organizationId: ctx.organizationId,
      projectId: ctx.projectId,
      applicationId,
      ts,
      receivedAt: ctx.now,
      severity: e.severity ? SEVERITY_LEVEL[e.severity] : e.event_type === 'LOG' ? SEVERITY_LEVEL.INFO : null,
      service: str(e.service),
      environment: str(e.environment),
      release: str(e.release),
      hostId: str(e.host_id),
      containerId: str(e.container_id),
      sessionId: str(e.session_id),
      requestId: str(e.request_id),
      traceId: str(e.trace_id),
      spanId: str(e.span_id),
      attributes: sanitizeAttributes(e.attributes),
      data: normalizedData,
    },
  };
}

/** Transactions: route-like names are normalized; query strings (often secrets or ids) are removed from URLs. */
export function scrubTransaction(d: TransactionData): TransactionData {
  const noQuery = (u: string) => u.split(/[?#]/)[0]!;
  return {
    ...d,
    name: normalizeTransactionName(d.name),
    ...(d.http ? { http: { ...d.http, ...(d.http.url ? { url: noQuery(d.http.url) } : {}) } } : {}),
    ...(d.spans
      ? {
          spans: d.spans.map((sp) => ({
            ...sp,
            ...(sp.description && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) /.test(sp.description) ? { description: noQuery(sp.description) } : {}),
            ...(sp.data && typeof sp.data.url === 'string' ? { data: { ...sp.data, url: noQuery(sp.data.url) } } : {}),
          })),
        }
      : {}),
  };
}

/**
 * Server-side scrubbing for ERROR payloads: secrets in messages, URLs, breadcrumbs and tags are filtered
 * whatever the SDK did. Only known fields are kept.
 */
export function scrubError(d: ErrorData): ErrorData {
  const out: ErrorData = {
    exceptions: d.exceptions.map((x) => ({
      ...x,
      ...(x.value !== undefined ? { value: scrubText(x.value) } : {}),
      ...(x.stacktrace
        ? {
            stacktrace: {
              frames: x.stacktrace.frames.map((f) => ({
                ...f,
                ...(f.filename ? { filename: scrubText(f.filename) } : {}),
                ...(f.abs_path ? { abs_path: scrubText(f.abs_path) } : {}),
              })),
            },
          }
        : {}),
    })),
  };
  if (d.fingerprint) out.fingerprint = d.fingerprint;
  if (d.level) out.level = d.level;
  if (d.user_id) out.user_id = d.user_id;
  if (d.request) out.request = { ...d.request, ...(d.request.url ? { url: scrubText(d.request.url) } : {}) };
  if (d.tags) out.tags = scrubValue('', d.tags) as Record<string, unknown>;
  if (d.breadcrumbs)
    out.breadcrumbs = d.breadcrumbs.map((b) => ({
      ...b,
      ...(b.message ? { message: scrubText(b.message) } : {}),
      ...(b.data ? { data: scrubValue('', b.data) as Record<string, unknown> } : {}),
    }));
  return out;
}
