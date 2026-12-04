import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Transaction } from './tracing.ts';

export interface Breadcrumb {
  timestamp: string;
  category: string;
  level?: string;
  message?: string;
  data?: Record<string, unknown>;
}

/** Per-request (or per-job) context propagated through async calls. */
export interface Scope {
  requestId?: string;
  traceId?: string;
  spanId?: string;
  request?: { method?: string; url?: string; route?: string };
  userId?: string;
  tags: Record<string, unknown>;
  breadcrumbs: Breadcrumb[];
  /** This service's segment of the trace (set by the request integrations and startTransaction). */
  transaction?: Transaction;
  /** Span that new child spans and outgoing calls hang under. */
  activeSpanId?: string;
}

export const storage = new AsyncLocalStorage<Scope>();
export const currentScope = (): Scope | undefined => storage.getStore();

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export interface IncomingTrace {
  traceId: string;
  parentSpanId?: string;
  /** Upstream sampling decision (from the traceparent flags), when there is an upstream. */
  sampled?: boolean;
}

/** Reads W3C traceparent; a missing or invalid header starts a new trace. */
export function incomingTrace(header: string | undefined): IncomingTrace {
  const tp = TRACEPARENT.exec((header ?? '').trim().toLowerCase());
  if (!tp || /^0+$/.test(tp[1]!) || /^0+$/.test(tp[2]!)) return { traceId: randomBytes(16).toString('hex') };
  return { traceId: tp[1]!, parentSpanId: tp[2]!, sampled: (parseInt(tp[3]!, 16) & 1) === 1 };
}

/** Builds a scope from incoming headers: W3C traceparent, x-request-id. */
export function scopeFromHeaders(headers: Record<string, string | string[] | undefined>, method?: string, url?: string): Scope & { incoming: IncomingTrace } {
  const h = (k: string) => {
    const v = headers[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const incoming = incomingTrace(h('traceparent'));
  const requestId = h('x-request-id')?.slice(0, 128) || randomUUID();
  return {
    incoming,
    requestId,
    traceId: incoming.traceId,
    spanId: randomBytes(8).toString('hex'),
    request: { ...(method ? { method } : {}), ...(url ? { url } : {}) },
    tags: {},
    breadcrumbs: [],
  };
}

export function addCrumb(list: Breadcrumb[], b: Omit<Breadcrumb, 'timestamp'>, max = 50): void {
  list.push({ timestamp: new Date().toISOString(), ...b });
  if (list.length > max) list.shift();
}
