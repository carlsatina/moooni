import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Level, NodeMonitorConfig, OutgoingEvent, Severity } from './types.ts';
import { Transport } from './transport.ts';
import { toExceptions } from './stack.ts';
import { addCrumb, currentScope, storage, type Breadcrumb, type IncomingTrace, type Scope } from './context.ts';
import { Transaction, instrumentOutgoing, newTraceId } from './tracing.ts';
import { ProcessMetrics } from './process-metrics.ts';
import { MetricsAggregator, type Counter, type Gauge, type Histogram, type HistogramOptions, type MetricOptions } from './metrics.ts';

const SEVERITY_RANK: Record<Severity, number> = { TRACE: 1, DEBUG: 2, INFO: 3, WARN: 4, ERROR: 5, FATAL: 6 };
const SENSITIVE = /pass(word|wd)?|secret|token|api[-_]?key|auth|cookie|session[-_]?id|card|cvv|ssn/i;

export interface CaptureOptions {
  handled?: boolean;
  level?: Level;
  tags?: Record<string, unknown>;
  fingerprint?: string[];
}

function parseIncoming(h: string): IncomingTrace {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(h.trim().toLowerCase());
  return m ? { traceId: m[1]!, parentSpanId: m[2]!, sampled: (parseInt(m[3]!, 16) & 1) === 1 } : { traceId: newTraceId() };
}

function scrub(obj: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!obj) return undefined;
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, SENSITIVE.test(k) ? '[Filtered]' : v]));
}

export class NodeClient {
  readonly cfg: NodeMonitorConfig;
  readonly transport: Transport;
  readonly #root = process.cwd();
  readonly #globalCrumbs: Breadcrumb[] = [];
  readonly #globalTags: Record<string, unknown> = {};
  #userId: string | null = null;
  #cleanup: (() => void)[] = [];
  /** Application metrics; null when `metrics: false`. */
  readonly metrics: MetricsAggregator | null = null;

  constructor(cfg: NodeMonitorConfig) {
    this.cfg = cfg;
    this.transport = new Transport(cfg.endpoint, {
      apiKey: cfg.apiKey,
      maxBatchSize: cfg.maxBatchSize ?? 100,
      maxQueueSize: cfg.maxQueueSize ?? 5000,
      flushInterval: cfg.flushInterval ?? 2000,
      debug: !!cfg.debug,
    });
    if (cfg.captureUnhandled !== false) this.#installProcessHandlers();
    if (cfg.tracePropagation !== false) this.#cleanup.push(instrumentOutgoing(cfg.endpoint.replace(/\/$/, '')));
    if (cfg.processMetrics !== false) {
      const pm = new ProcessMetrics((data) => this.#emit('METRIC', data), cfg.processMetricsInterval ?? 30_000);
      pm.start();
      this.#cleanup.push(() => pm.stop());
    }
    if (cfg.metrics !== false) {
      // Exports are not part of any request: emitted outside the current scope (no request / trace ids).
      const agg = new MetricsAggregator(
        (data) => storage.exit(() => this.#emit('METRIC', data)),
        cfg.metricsInterval ?? 60_000,
        (msg) => cfg.debug && console.warn(`[moooni] ${msg}`),
      );
      agg.start();
      this.metrics = agg;
      this.#cleanup.push(() => agg.stop());
    }
    const beforeExit = () => {
      this.metrics?.collectPending();
      void this.transport.flush();
    };
    process.on('beforeExit', beforeExit);
    this.#cleanup.push(() => process.off('beforeExit', beforeExit));
  }

  // ---------- public ----------
  captureException(err: unknown, opts: CaptureOptions = {}): string | null {
    return this.#captureExceptions(toExceptions(err, this.#root, this.cfg.contextLines !== false, 'manual', opts.handled ?? true), opts);
  }

  captureMessage(message: string, level: Level = 'error'): string | null {
    return this.#captureExceptions([{ type: 'Message', value: String(message).slice(0, 8192) }], { level });
  }

  log(severity: Severity, message: string, attributes?: Record<string, unknown>, logger?: string): void {
    if (SEVERITY_RANK[severity] < SEVERITY_RANK[this.cfg.minLogSeverity ?? 'INFO']) return;
    const scope = currentScope();
    this.#emit('LOG', { message: String(message).slice(0, 32_768), ...(logger ? { logger } : {}) }, severity, attributes);
    addCrumb(scope?.breadcrumbs ?? this.#globalCrumbs, { category: logger ?? 'log', level: severity.toLowerCase(), message: String(message).slice(0, 300) });
  }

  addBreadcrumb(category: string, message?: string, data?: Record<string, unknown>): void {
    addCrumb(currentScope()?.breadcrumbs ?? this.#globalCrumbs, { category, ...(message ? { message } : {}), ...(data ? { data: scrub(data)! } : {}) });
  }

  /** Tags on the current request scope, or globally outside a request. */
  setTag(key: string, value: unknown): void {
    (currentScope()?.tags ?? this.#globalTags)[key] = value;
  }

  /** Opaque user id (never an e-mail or name), on the current request scope or globally. */
  setUser(id: string | null): void {
    const scope = currentScope();
    if (scope) {
      if (id) scope.userId = id;
      else delete scope.userId;
    } else this.#userId = id;
  }

  /** A counter (delta sum): `counter('sales.completed').add(1, { payment_method: 'cash' })`. */
  counter(name: string, opts?: MetricOptions): Counter {
    return { add: (value = 1, attributes) => this.metrics?.add(name, opts, value, attributes) };
  }

  /** A histogram (durations, amounts): `histogram('checkout.duration', { unit: 'ms' }).record(42)`. */
  histogram(name: string, opts?: HistogramOptions): Histogram {
    return { record: (value, attributes) => this.metrics?.record(name, opts, value, attributes) };
  }

  /** A gauge (a current level, e.g. queue depth), reported every interval until changed. */
  gauge(name: string, opts?: MetricOptions): Gauge {
    return { set: (value, attributes) => this.metrics?.set(name, opts, value, attributes) };
  }

  get tracingEnabled(): boolean {
    return (this.cfg.tracesSampleRate ?? 0) > 0;
  }

  /** Creates a transaction for an incoming request / job (sampling decided here). */
  createTransaction(name: string, op: string, incoming: IncomingTrace): Transaction {
    const rate = Math.min(1, Math.max(0, this.cfg.tracesSampleRate ?? 0));
    const sampled = rate > 0 && (incoming.sampled ?? Math.random() < rate);
    return new Transaction({ name, op, traceId: incoming.traceId, ...(incoming.parentSpanId ? { parentSpanId: incoming.parentSpanId } : {}), sampled, sampleRate: rate || 1 });
  }

  /** Sends a finished transaction (nothing when it was not sampled). */
  finishTransaction(tx: Transaction): void {
    const payload = tx.finish();
    if (payload) this.#emit('TRANSACTION', payload, undefined, undefined, { timestamp: new Date(tx.startEpoch).toISOString(), traceId: tx.traceId, spanId: tx.spanId });
  }

  /**
   * Runs a background job as a transaction (its own trace unless `traceparent` continues one). Errors mark it as
   * failed and are rethrown.
   */
  runTransaction<T>(name: string, op: string, fn: () => T, traceparent?: string): T {
    const incoming = traceparent ? parseIncoming(traceparent) : { traceId: newTraceId() };
    const tx = this.createTransaction(name, op, incoming);
    const scope: Scope = { tags: {}, breadcrumbs: [], requestId: randomUUID(), traceId: tx.traceId, spanId: tx.spanId, transaction: tx };
    let result: T;
    try {
      result = storage.run(scope, fn);
    } catch (err) {
      tx.status = 'error';
      this.finishTransaction(tx);
      throw err;
    }
    if (result && typeof (result as { then?: unknown }).then === 'function')
      return (result as unknown as Promise<unknown>).then(
        (v) => {
          this.finishTransaction(tx);
          return v;
        },
        (err) => {
          tx.status = 'error';
          this.finishTransaction(tx);
          throw err;
        },
      ) as T;
    this.finishTransaction(tx);
    return result;
  }

  /** Runs `fn` in a fresh scope (for jobs, queue consumers, scripts). */
  withScope<T>(fn: () => T, scope: Partial<Scope> = {}): T {
    return storage.run({ tags: {}, breadcrumbs: [], requestId: randomUUID(), ...scope }, fn);
  }

  async flush(timeoutMs = 5000): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), timeoutMs);
      timer.unref();
    });
    this.metrics?.collectPending();
    const done = this.transport.flush().then(() => true);
    const ok = await Promise.race([done, timeout]);
    clearTimeout(timer);
    return ok;
  }

  async close(timeoutMs = 5000): Promise<void> {
    for (const fn of this.#cleanup) fn();
    this.#cleanup = [];
    await this.flush(timeoutMs);
    this.transport.close();
  }

  // ---------- internals ----------
  #captureExceptions(exceptions: ReturnType<typeof toExceptions>, opts: CaptureOptions): string | null {
    const first = exceptions[0];
    if (!first) return null;
    const msg = `${first.type}: ${first.value ?? ''}`;
    if ((this.cfg.ignoreErrors ?? []).some((p) => (typeof p === 'string' ? msg.includes(p) : p.test(msg)))) return null;
    const scope = currentScope();
    const level = opts.level ?? 'error';
    const userId = scope?.userId ?? this.#userId;
    const tags = { ...this.#globalTags, ...scope?.tags, ...opts.tags };
    const id = this.#emit(
      'ERROR',
      {
        exceptions,
        breadcrumbs: [...this.#globalCrumbs, ...(scope?.breadcrumbs ?? [])].slice(-50),
        ...(scope?.request ? { request: scope.request } : {}),
        ...(userId ? { user_id: userId } : {}),
        level,
        ...(Object.keys(tags).length ? { tags: scrub(tags) } : {}),
        ...(opts.fingerprint ? { fingerprint: opts.fingerprint } : {}),
      },
      level === 'fatal' ? 'FATAL' : level === 'warning' ? 'WARN' : 'ERROR',
    );
    addCrumb(scope?.breadcrumbs ?? this.#globalCrumbs, { category: 'error', level: 'error', message: msg.slice(0, 300) });
    return id;
  }

  #emit(
    type: OutgoingEvent['event_type'],
    data: Record<string, unknown>,
    severity?: Severity,
    attributes?: Record<string, unknown>,
    ids?: { timestamp: string; traceId: string; spanId: string },
  ): string | null {
    const scope = currentScope();
    let event: OutgoingEvent | null = {
      schema_version: 1,
      event_id: randomUUID(),
      event_type: type,
      timestamp: ids?.timestamp ?? new Date().toISOString(),
      ...(severity ? { severity } : {}),
      ...(this.cfg.applicationId ? { application_id: this.cfg.applicationId } : {}),
      ...(this.cfg.service ? { service: this.cfg.service } : {}),
      ...(this.cfg.environment ? { environment: this.cfg.environment } : {}),
      ...(this.cfg.release ? { release: this.cfg.release } : {}),
      host_id: this.cfg.hostId ?? hostname(),
      ...(scope?.requestId ? { request_id: scope.requestId } : {}),
      ...(ids ? { trace_id: ids.traceId, span_id: ids.spanId } : scope?.traceId ? { trace_id: scope.traceId, ...(scope.spanId ? { span_id: scope.spanId } : {}) } : {}),
      ...(attributes && Object.keys(attributes).length ? { attributes: scrub(attributes)! } : {}),
      data,
    };
    if (this.cfg.beforeSend) {
      try {
        event = this.cfg.beforeSend(event);
      } catch {
        /* a throwing hook must not break the app */
      }
    }
    if (!event) return null;
    this.transport.push(event);
    return event.event_id;
  }

  #installProcessHandlers(): void {
    const exit = this.cfg.exitOnFatal !== false;
    const onException = (err: Error, origin: string) => {
      this.#captureExceptions(toExceptions(err, this.#root, this.cfg.contextLines !== false, 'onuncaughtexception', false), { level: 'fatal' });
      if (!exit) return;
      // Preserve Node's default: print the error and exit with code 1 — after giving the report a chance to leave.
      console.error(origin === 'unhandledRejection' ? 'Unhandled promise rejection:' : 'Uncaught exception:', err);
      void this.flush(2000).finally(() => process.exit(1));
    };
    const onRejection = (reason: unknown) => {
      this.#captureExceptions(toExceptions(reason, this.#root, this.cfg.contextLines !== false, 'onunhandledrejection', false), { level: 'error' });
      if (!exit) return;
      console.error('Unhandled promise rejection:', reason);
      void this.flush(2000).finally(() => process.exit(1));
    };
    process.on('uncaughtException', onException);
    process.on('unhandledRejection', onRejection);
    this.#cleanup.push(() => {
      process.off('uncaughtException', onException);
      process.off('unhandledRejection', onRejection);
    });
  }
}
