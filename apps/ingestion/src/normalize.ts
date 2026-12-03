import { Compile } from 'typebox/compile';
import {
  EnvelopeSchema,
  LIMITS,
  LogDataSchema,
  SEVERITY_LEVEL,
  sanitizeAttributes,
  type EventType,
  type NormalizedEvent,
} from '@moooni/telemetry-schema';
import { uuidv7 } from '@moooni/shared';

const envelopeValidator = Compile(EnvelopeSchema);
const dataValidators: Partial<Record<EventType, ReturnType<typeof Compile>>> = {
  LOG: Compile(LogDataSchema),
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
