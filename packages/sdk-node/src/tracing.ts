import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { syncBuiltinESMExports } from 'node:module';
/*
 * Default imports: the builtins' own module.exports objects, which are what get patched, in both the ESM and the
 * CommonJS build. Not createRequire(import.meta.url): tsup leaves import.meta.url undefined in the CommonJS
 * bundle, so createRequire threw and init() failed silently for every CommonJS application.
 */
import httpModule from 'node:http';
import httpsModule from 'node:https';
import { currentScope, storage, type Scope } from './context.ts';

/**
 * Transactions and spans (ADR 0016). A transaction is this service's segment of a trace: an incoming request or a
 * job. Spans are timed operations inside it (outgoing HTTP, database queries, custom work). The W3C `traceparent`
 * header links segments across services: incoming headers continue a trace (and its sampling decision), outgoing
 * fetch / http requests carry it on.
 */
export interface SpanRecord {
  span_id: string;
  parent_span_id: string;
  op: string;
  description?: string;
  start_offset_ms: number;
  duration_ms: number;
  status?: string;
  data?: Record<string, string | number | boolean>;
}

const MAX_SPANS = 1000;
export const newSpanId = () => randomBytes(8).toString('hex');
export const newTraceId = () => randomBytes(16).toString('hex');
const round = (n: number) => Math.round(n * 100) / 100;

export class Transaction {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly sampled: boolean;
  readonly sampleRate: number;
  readonly startEpoch = Date.now();
  readonly #start = performance.now();
  name: string;
  op: string;
  status = 'ok';
  http: { method?: string; status_code?: number; url?: string } | undefined;
  readonly spans: SpanRecord[] = [];
  finished = false;

  constructor(o: { name: string; op: string; traceId: string; parentSpanId?: string; sampled: boolean; sampleRate: number }) {
    this.name = o.name;
    this.op = o.op;
    this.traceId = o.traceId;
    this.spanId = newSpanId();
    this.parentSpanId = o.parentSpanId;
    this.sampled = o.sampled;
    this.sampleRate = o.sampleRate;
  }

  /** Starts a child span; call the returned function to end it. */
  startChild(op: string, description: string | undefined, parentSpanId: string | undefined): { spanId: string; end: (status?: string, data?: SpanRecord['data']) => void } {
    const spanId = newSpanId();
    const start = performance.now();
    let ended = false;
    return {
      spanId,
      end: (status = 'ok', data) => {
        if (ended || this.finished || this.spans.length >= MAX_SPANS) return;
        ended = true;
        this.spans.push({
          span_id: spanId,
          parent_span_id: parentSpanId ?? this.spanId,
          op: op.slice(0, 64),
          ...(description ? { description: description.slice(0, 2048) } : {}),
          start_offset_ms: round(Math.max(0, start - this.#start)),
          duration_ms: round(performance.now() - start),
          status,
          ...(data && Object.keys(data).length ? { data } : {}),
        });
      },
    };
  }

  /** Ends the transaction; returns the TRANSACTION payload (or null when not sampled or already ended). */
  finish(): Record<string, unknown> | null {
    if (this.finished) return null;
    this.finished = true;
    if (!this.sampled) return null;
    return {
      name: this.name.slice(0, 512),
      op: this.op,
      ...(this.parentSpanId ? { parent_span_id: this.parentSpanId } : {}),
      duration_ms: round(performance.now() - this.#start),
      status: this.status,
      sample_rate: this.sampleRate,
      ...(this.http ? { http: this.http } : {}),
      ...(this.spans.length ? { spans: this.spans } : {}),
    };
  }
}

/** W3C traceparent for an outgoing call made from `parentSpanId`. */
export const traceparent = (traceId: string, parentSpanId: string, sampled: boolean) => `00-${traceId}-${parentSpanId}-${sampled ? '01' : '00'}`;

/** Runs `fn` as a span of the current transaction (no-op outside a sampled transaction). */
export function withSpan<T>(op: string, description: string | undefined, fn: () => T): T {
  const scope = currentScope();
  const tx = scope?.transaction;
  if (!scope || !tx?.sampled || tx.finished) return fn();
  const span = tx.startChild(op, description, scope.activeSpanId);
  const child: Scope = { ...scope, activeSpanId: span.spanId };
  let result: T;
  try {
    result = storage.run(child, fn);
  } catch (err) {
    span.end('error');
    throw err;
  }
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    return (result as unknown as Promise<unknown>).then(
      (v) => {
        span.end('ok');
        return v;
      },
      (err) => {
        span.end('error');
        throw err;
      },
    ) as T;
  }
  span.end('ok');
  return result;
}

const stripQuery = (u: string) => u.split(/[?#]/)[0]!;

/** Parent span id for outgoing calls from the current scope. */
function parentOf(scope: Scope): string | undefined {
  return scope.activeSpanId ?? scope.transaction?.spanId ?? scope.spanId;
}

/**
 * Wraps global fetch and node:http(s) request/get: outgoing calls inside a request carry `traceparent`, and in a
 * sampled transaction they are recorded as http.client spans. Calls to `skipUrl` (the SDK's own endpoint) are left
 * alone. Returns a function that restores the originals.
 */
export function instrumentOutgoing(skipUrl: string): () => void {
  const restore: (() => void)[] = [];
  const origFetch = globalThis.fetch;
  if (origFetch && !(origFetch as { __moooni?: boolean }).__moooni) {
    const wrapped = async function (input: string | URL | Request, init?: RequestInit): Promise<Response> {
      const scope = currentScope();
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!scope?.traceId || url.startsWith(skipUrl)) return origFetch(input, init);
      const tx = scope.transaction;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const span = tx?.sampled && !tx.finished ? tx.startChild('http.client', `${method} ${stripQuery(url)}`, scope.activeSpanId) : null;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!headers.has('traceparent')) headers.set('traceparent', traceparent(scope.traceId, span?.spanId ?? parentOf(scope)!, tx?.sampled ?? false));
      try {
        const res = await origFetch(input, { ...init, headers });
        span?.end(res.status >= 500 ? 'error' : 'ok', { 'http.status_code': res.status });
        return res;
      } catch (err) {
        span?.end('error');
        throw err;
      }
    };
    (wrapped as unknown as { __moooni: boolean }).__moooni = true;
    globalThis.fetch = wrapped as typeof fetch;
    restore.push(() => {
      if (globalThis.fetch === (wrapped as typeof fetch)) globalThis.fetch = origFetch;
    });
  }

  for (const modName of ['node:http', 'node:https'] as const) {
    const mod = (modName === 'node:https' ? httpsModule : httpModule) as typeof import('node:http') & { __moooni?: boolean };
    if (mod.__moooni) continue;
    const proto = modName === 'node:https' ? 'https:' : 'http:';
    const origRequest = mod.request;
    const origGet = mod.get;
    const wrap = (orig: typeof mod.request, isGet: boolean) =>
      function (this: unknown, ...args: unknown[]) {
        const scope = currentScope();
        if (!scope?.traceId) return (orig as (...a: unknown[]) => unknown).apply(this, args);
        // (url, options?, cb?) or (options, cb?)
        let url: URL | null = null;
        let options: Record<string, unknown> = {};
        let cb: unknown;
        if (typeof args[0] === 'string' || args[0] instanceof URL) {
          url = new URL(String(args[0]));
          if (typeof args[1] === 'function') cb = args[1];
          else {
            options = { ...((args[1] as Record<string, unknown>) ?? {}) };
            cb = args[2];
          }
        } else {
          options = { ...((args[0] as Record<string, unknown>) ?? {}) };
          cb = args[1];
        }
        const href = url?.href ?? `${(options.protocol as string) ?? proto}//${(options.hostname as string) ?? (options.host as string) ?? 'localhost'}${options.port ? `:${options.port}` : ''}${(options.path as string) ?? '/'}`;
        if (href.startsWith(skipUrl)) return (orig as (...a: unknown[]) => unknown).apply(this, args);
        const tx = scope.transaction;
        const method = String(options.method ?? 'GET').toUpperCase();
        const span = tx?.sampled && !tx.finished ? tx.startChild('http.client', `${method} ${stripQuery(href)}`, scope.activeSpanId) : null;
        const headers = { ...((options.headers as Record<string, unknown>) ?? {}) };
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'traceparent')) headers.traceparent = traceparent(scope.traceId, span?.spanId ?? parentOf(scope)!, tx?.sampled ?? false);
        options.headers = headers;
        const req = (url ? (orig as (...a: unknown[]) => import('node:http').ClientRequest)(url, options, cb) : (orig as (...a: unknown[]) => import('node:http').ClientRequest)(options, cb));
        if (span) {
          req.once('response', (res) => {
            // 'close' also fires when the caller never reads the body.
            const done = () => span.end((res.statusCode ?? 0) >= 500 ? 'error' : 'ok', { 'http.status_code': res.statusCode ?? 0 });
            res.once('end', done);
            res.once('close', done);
          });
          req.once('error', () => span.end('error'));
        }
        if (isGet) req.end();
        return req;
      };
    mod.request = wrap(origRequest, false) as typeof mod.request;
    // http.get = request + end(); wrap the original request so it is not traced twice.
    mod.get = wrap(origRequest, true) as typeof mod.get;
    mod.__moooni = true;
    restore.push(() => {
      mod.request = origRequest;
      mod.get = origGet;
      delete mod.__moooni;
    });
  }
  syncBuiltinESMExports();
  return () => {
    for (const fn of restore) fn();
    syncBuiltinESMExports();
  };
}

interface PgLike {
  Client: { prototype: { query: (...args: unknown[]) => unknown } };
}

/** Records pg queries (text only, never values) as db.query spans: `Monitor.instrumentPg(pg)`. */
export function instrumentPg(pg: PgLike): void {
  const proto = pg.Client.prototype as { query: (...args: unknown[]) => unknown; __moooni?: boolean };
  if (proto.__moooni) return;
  const orig = proto.query;
  proto.query = function (this: unknown, ...args: unknown[]) {
    const scope = currentScope();
    const tx = scope?.transaction;
    const first = args[0] as string | { text?: string; submit?: unknown } | undefined;
    if (!scope || !tx?.sampled || tx.finished || (first && typeof first === 'object' && typeof first.submit === 'function')) return orig.apply(this, args);
    const text = typeof first === 'string' ? first : (first?.text ?? '');
    const span = tx.startChild('db.query', text.replace(/\s+/g, ' ').trim(), scope.activeSpanId);
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      args[args.length - 1] = function (this: unknown, err: unknown, ...rest: unknown[]) {
        span.end(err ? 'error' : 'ok');
        return (last as (...a: unknown[]) => unknown).call(this, err, ...rest);
      };
      return orig.apply(this, args);
    }
    const result = orig.apply(this, args) as Promise<{ rowCount?: number }> | undefined;
    if (result && typeof result.then === 'function')
      result.then(
        (r) => span.end('ok', typeof r?.rowCount === 'number' ? { 'db.rows': r.rowCount } : undefined),
        () => span.end('error'),
      );
    return result;
  };
  proto.__moooni = true;
}
