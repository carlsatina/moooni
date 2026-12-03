import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';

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
}

export const storage = new AsyncLocalStorage<Scope>();
export const currentScope = (): Scope | undefined => storage.getStore();

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/** Builds a scope from incoming headers: W3C traceparent, x-request-id. */
export function scopeFromHeaders(headers: Record<string, string | string[] | undefined>, method?: string, url?: string): Scope {
  const h = (k: string) => {
    const v = headers[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const tp = TRACEPARENT.exec(h('traceparent') ?? '');
  const requestId = h('x-request-id')?.slice(0, 128) || randomUUID();
  return {
    requestId,
    traceId: tp?.[1] ?? randomBytes(16).toString('hex'),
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
