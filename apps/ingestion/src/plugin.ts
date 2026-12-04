import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { Compile } from 'typebox/compile';
import {
  EVENT_LANE,
  IngestBatchSchema,
  LIMITS,
  type EventType,
  type IngestRejection,
  type Lane,
  type NormalizedEvent,
} from '@moooni/telemetry-schema';
import type { Logger } from '@moooni/shared';
import { LocalRateLimiter, type RateLimiter, type TelemetryQueue } from '@moooni/queue';
import type { MetricsBuffer } from '@moooni/telemetry-storage';
import type { PrismaClient, ApiKeyType } from '@moooni/database';
import { KeyResolver, type ResolvedKey } from './key-resolver.ts';
import { normalizeEvent } from './normalize.ts';
import { buildRequestContext } from './analytics.ts';
import { registerOtlp } from './otlp/routes.ts';
import type { DailySalt } from './salt.ts';
import type { GeoLookup } from './geo.ts';

const gunzipAsync = promisify(gunzip);
const batchValidator = Compile(IngestBatchSchema);

export interface IngestionDeps {
  prisma: PrismaClient;
  queue: TelemetryQueue;
  metrics: MetricsBuffer;
  logger: Logger;
  keyCacheTtlMs: number;
  supportedTypes: ReadonlySet<EventType>;
  salt: DailySalt;
  geo: GeoLookup;
  /** Per-key quotas; process-local when omitted. */
  rateLimiter?: RateLimiter;
}

/** Which event types each credential type may send. */
const KEY_TYPE_EVENTS: Record<'BROWSER_INGEST' | 'SERVER_INGEST' | 'AGENT', ReadonlySet<EventType>> = {
  BROWSER_INGEST: new Set(['LOG', 'ERROR', 'PAGE_VIEW', 'CUSTOM_EVENT', 'SESSION', 'TRANSACTION', 'SPAN']),
  SERVER_INGEST: new Set([
    'LOG',
    'ERROR',
    'CUSTOM_EVENT',
    'METRIC',
    'TRANSACTION',
    'SPAN',
    'DEPLOYMENT',
    'HEARTBEAT',
  ]),
  AGENT: new Set(['LOG', 'METRIC', 'HEARTBEAT']),
};

/** Endpoints and the event types they accept. More are registered as their sinks are implemented. */
const ENDPOINTS: Record<string, ReadonlySet<EventType> | 'any'> = {
  events: 'any',
  logs: new Set(['LOG']),
  errors: new Set(['ERROR']),
  metrics: new Set(['METRIC']),
  heartbeat: new Set(['HEARTBEAT']),
  analytics: new Set(['PAGE_VIEW', 'CUSTOM_EVENT']),
  traces: new Set(['TRANSACTION']),
};

function sendError(reply: FastifyReply, status: number, code: string, message: string, retryAfter?: number) {
  if (retryAfter) reply.header('retry-after', String(retryAfter));
  return reply.code(status).send({ error: { code, message, requestId: reply.request.id } });
}

function extractToken(req: FastifyRequest): { token: string; viaQuery: boolean } | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return { token: auth.slice(7).trim(), viaQuery: false };
  const header = req.headers['x-moooni-key'];
  if (typeof header === 'string' && header) return { token: header, viaQuery: false };
  const q = (req.query as Record<string, unknown> | undefined)?.key;
  if (typeof q === 'string' && q) return { token: q, viaQuery: true };
  return null;
}

/**
 * Ingestion endpoints. Request path: authenticate → origin check → parse/decompress (bounded)
 * → validate → quota → normalize → enqueue by priority lane → 202. No telemetry table writes here.
 */
export async function ingestionPlugin(app: FastifyInstance, deps: IngestionDeps): Promise<void> {
  const keys = new KeyResolver(deps.prisma, deps.keyCacheTtlMs);
  const limiter = deps.rateLimiter ?? new LocalRateLimiter();
  const { metrics } = deps;

  await app.register(cors, {
    origin: true,
    methods: ['POST', 'OPTIONS'],
    allowedHeaders: ['content-type', 'content-encoding', 'authorization', 'x-moooni-key'],
    exposedHeaders: ['retry-after'],
    maxAge: 86400,
    credentials: false,
  });
  // Chrome Private Network Access: a public website may report to a Moooni instance on a private network.
  // Ingestion endpoints are key-authenticated and credential-less, so allowing it here is safe.
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS' && req.headers['access-control-request-private-network'] === 'true')
      reply.header('access-control-allow-private-network', 'true');
  });

  // Own body parsing in this encapsulated context: bounded raw size, bounded gunzip output,
  // text/plain accepted for navigator.sendBeacon.
  app.removeAllContentTypeParsers();
  // Bounded raw size, bounded gunzip output (decompression-bomb safe).
  const decompress = async (req: FastifyRequest, body: Buffer): Promise<Buffer> => {
    const enc = req.headers['content-encoding'];
    if (enc === 'gzip') {
      try {
        return await gunzipAsync(body, { maxOutputLength: LIMITS.maxDecompressedBodyBytes });
      } catch (err) {
        const e = new Error(
          (err as Error).message.includes('maxOutputLength') || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
            ? 'Decompressed payload too large'
            : 'Invalid gzip payload',
        ) as Error & { statusCode: number };
        e.statusCode = e.message.includes('too large') ? 413 : 400;
        throw e;
      }
    }
    if (enc && enc !== 'identity') {
      const e = new Error(`Unsupported content-encoding: ${enc}`) as Error & { statusCode: number };
      e.statusCode = 415;
      throw e;
    }
    return body;
  };
  // JSON (text/plain for navigator.sendBeacon; OTLP/JSON uses application/json).
  app.addContentTypeParser(
    ['application/json', 'text/plain'],
    { parseAs: 'buffer', bodyLimit: LIMITS.maxCompressedBodyBytes },
    async (req: FastifyRequest, body: Buffer) => {
      const buf = await decompress(req, body);
      try {
        return JSON.parse(buf.toString('utf8'));
      } catch {
        const e = new Error('Body is not valid JSON') as Error & { statusCode: number };
        e.statusCode = 400;
        throw e;
      }
    },
  );
  // OTLP/HTTP protobuf: decoded by the OTLP route (the raw bytes are passed on).
  app.addContentTypeParser(
    'application/x-protobuf',
    { parseAs: 'buffer', bodyLimit: LIMITS.maxCompressedBodyBytes },
    async (req: FastifyRequest, body: Buffer) => decompress(req, body),
  );

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) deps.logger.error({ err, reqId: req.id }, 'ingestion error');
    metrics.inc(
      status === 413
        ? 'ingest.requests.too_large'
        : status === 500
          ? 'ingest.requests.error'
          : 'ingest.requests.bad',
    );
    const code = status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 500 ? 'INTERNAL' : 'BAD_REQUEST';
    return sendError(reply, status, code, status === 500 ? 'Internal error' : err.message);
  });

  const timed =
    (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
      const started = performance.now();
      metrics.inc('ingest.requests');
      try {
        return await fn(req, reply);
      } finally {
        metrics.observe('ingest.latency_ms', performance.now() - started);
      }
    };

  /** The caller's key, or null after an error response has been sent (401 / 403). */
  async function authenticate(req: FastifyRequest, reply: FastifyReply): Promise<ResolvedKey | null> {
    const t = extractToken(req);
    const key: ResolvedKey | null = t ? await keys.resolve(t.token) : null;
    if (!t || !key) {
      metrics.inc('ingest.requests.unauthorized');
      void sendError(reply, 401, 'UNAUTHENTICATED', 'Missing, invalid, expired or revoked ingestion key');
      return null;
    }
    if (t.viaQuery && key.type !== 'BROWSER_INGEST') {
      void sendError(reply, 401, 'UNAUTHENTICATED', 'Only browser keys may be passed as a query parameter');
      return null;
    }
    if (key.type === 'BROWSER_INGEST' && key.allowedOrigins.length > 0) {
      const origin = req.headers.origin;
      if (!origin || !key.allowedOrigins.includes(origin)) {
        metrics.inc('ingest.requests.forbidden_origin');
        void sendError(reply, 403, 'FORBIDDEN', 'Origin not allowed for this key');
        return null;
      }
    }
    return key;
  }

  /** Per-key quota for `n` events: seconds to wait, 0 when allowed. */
  async function quota(key: ResolvedKey, n: number): Promise<number> {
    const tLimit = performance.now();
    const wait = await limiter.take(key.id, n, key.rateLimitPerSec);
    metrics.observe('ingest.ratelimit_ms', performance.now() - tLimit);
    if (wait > 0) metrics.inc('ingest.events.rate_limited', n);
    return wait;
  }

  /** Normalize and enqueue raw envelopes (≤ maxEventsPerBatch); the quota has already been taken. */
  async function ingestEvents(req: FastifyRequest, key: ResolvedKey, endpointTypes: ReadonlySet<EventType> | 'any', events: unknown[]) {
    const keyTypes = KEY_TYPE_EVENTS[key.type as keyof typeof KEY_TYPE_EVENTS];
    const allowedTypes =
      endpointTypes === 'any' ? keyTypes : new Set([...endpointTypes].filter((x) => keyTypes.has(x)));
    const hasAnalytics = events.some((e) => {
      const t = (e as { event_type?: unknown } | null)?.event_type;
      return t === 'PAGE_VIEW' || t === 'CUSTOM_EVENT';
    });
    const ctx = {
      ...(hasAnalytics
        ? { analytics: buildRequestContext(req.ip, req.headers['user-agent'], await deps.salt.get(), deps.geo.country(req.ip)) }
        : {}),
      excludedIps: key.excludedIps,
      organizationId: key.organizationId,
      projectId: key.projectId,
      boundApplicationId: key.applicationId,
      projectApplicationIds: key.projectApplicationIds,
      allowedTypes,
      supportedTypes: deps.supportedTypes,
      now: Date.now(),
    };
    const rejected: (IngestRejection & { retryable?: boolean })[] = [];
    const lanes = new Map<Lane, { idx: number[]; events: NormalizedEvent[] }>();
    events.forEach((raw, index) => {
      const r = normalizeEvent(raw, ctx);
      if (!r.ok) return void rejected.push({ index, reason: r.reason });
      const lane = EVENT_LANE[r.event.eventType];
      let l = lanes.get(lane);
      if (!l) lanes.set(lane, (l = { idx: [], events: [] }));
      l.idx.push(index);
      l.events.push(r.event);
    });

    let accepted = 0;
    let retryAfter: number | undefined;
    for (const lane of [...lanes.keys()].sort()) {
      const l = lanes.get(lane)!;
      let res;
      const tEnqueue = performance.now();
      try {
        res = await deps.queue.enqueue('telemetry', lane, l.events);
        metrics.observe('ingest.enqueue_ms', performance.now() - tEnqueue);
      } catch (err) {
        deps.logger.error({ err }, 'enqueue failed');
        res = { ok: false, retryAfterSec: 10 };
      }
      if (res.ok) accepted += l.events.length;
      else {
        retryAfter = Math.max(retryAfter ?? 0, res.retryAfterSec ?? 5);
        for (const index of l.idx) rejected.push({ index, reason: 'overloaded', retryable: true });
      }
    }
    metrics.inc('ingest.events.accepted', accepted);
    metrics.inc('ingest.events.rejected', rejected.filter((r) => !r.retryable && r.reason !== 'bot_filtered' && r.reason !== 'excluded_internal_traffic').length);
    metrics.inc('ingest.events.bot_filtered', rejected.filter((r) => r.reason === 'bot_filtered').length);
    metrics.inc('ingest.events.excluded_internal', rejected.filter((r) => r.reason === 'excluded_internal_traffic').length);
    metrics.inc('ingest.events.dropped_overload', rejected.filter((r) => r.retryable).length);
    rejected.sort((a, b) => a.index - b.index);
    return { accepted, rejected, retryAfter };
  }

  /** Native Moooni endpoints: `{ events: [...] }` → 202 `{ accepted, rejected }`. */
  const native = (endpointTypes: ReadonlySet<EventType> | 'any') => async (req: FastifyRequest, reply: FastifyReply) => {
    const key = await authenticate(req, reply);
    if (!key) return reply;
    const body = req.body;
    if (!batchValidator.Check(body)) {
      metrics.inc('ingest.requests.bad');
      const first = [...batchValidator.Errors(body)][0];
      return sendError(
        reply,
        400,
        'VALIDATION_FAILED',
        `Invalid batch: ${first ? `${first.instancePath || '/'} ${first.message}` : ''}`,
      );
    }
    const wait = await quota(key, body.events.length);
    if (wait > 0) return sendError(reply, 429, 'RATE_LIMITED', 'Ingestion quota exceeded for this key', wait);
    const { accepted, rejected, retryAfter } = await ingestEvents(req, key, endpointTypes, body.events);
    if (accepted === 0 && retryAfter) {
      return sendError(reply, 429, 'OVERLOADED', 'Ingestion is temporarily overloaded', retryAfter);
    }
    if (retryAfter) reply.header('retry-after', String(retryAfter));
    return reply.code(202).send({ accepted, rejected });
  };

  for (const [name, types] of Object.entries(ENDPOINTS)) {
    app.post(`/api/v1/ingest/${name}`, timed(native(types)));
  }
  registerOtlp(app, { authenticate, quota, ingestEvents, metrics, timed });
}

export type { ApiKeyType };
