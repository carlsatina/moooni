import type { MonitorConfig, OutgoingEvent, Props, Severity } from './types';
import { Transport } from './transport';
import { Sessions } from './session';
import { cleanProps, uuid } from './util';
import { Breadcrumbs, describeElement, scrubUrl, toExceptions, type ExceptionPayload } from './errors';
import { BrowserTracing } from './tracing';

type Kind = OutgoingEvent['event_type'];

type OnHttp = (method: string, url: string, status: number, started: number, reportErrors: boolean, crumbs: boolean) => void;

export class Client {
  readonly cfg: MonitorConfig;
  readonly transport: Transport;
  readonly #sessions = new Sessions();
  readonly #context: Record<string, unknown> = {};
  readonly #sampledIn: boolean;
  readonly #analyticsAllowed: boolean;
  #minute = 0;
  #countThisMinute = 0;
  #lastUrl: string | null = null;
  #cleanup: (() => void)[] = [];
  readonly #crumbs = new Breadcrumbs();
  #userId: string | null = null;
  #lastError = { key: '', at: 0 };
  #tracing: BrowserTracing | null = null;

  constructor(cfg: MonitorConfig) {
    this.cfg = cfg;
    this.transport = new Transport({
      endpoint: cfg.endpoint,
      apiKey: cfg.apiKey,
      maxBatchSize: cfg.maxBatchSize ?? 20,
      maxQueueSize: cfg.maxQueueSize ?? 500,
      flushInterval: cfg.flushInterval ?? 5000,
      debug: !!cfg.debug,
    });
    this.#sampledIn = Math.random() < (cfg.sampleRate ?? 1);
    const dnt = typeof navigator !== 'undefined' && (navigator.doNotTrack === '1' || (globalThis as { doNotTrack?: string }).doNotTrack === '1');
    this.#analyticsAllowed = this.#sampledIn && !(cfg.respectDoNotTrack && dnt);
    this.transport.kick();
    if ((cfg.tracesSampleRate ?? 0) > 0 && typeof window !== 'undefined')
      this.#tracing = new BrowserTracing({
        sampleRate: Math.min(1, cfg.tracesSampleRate!),
        targets: cfg.tracePropagationTargets ?? [],
        ...(cfg.routeName ? { routeName: cfg.routeName } : {}),
        route: () => this.#currentRoute(),
        ingest: cfg.endpoint.replace(/\/+$/, ''),
        emit: (payload, ids) => this.#emit('TRANSACTION', payload, undefined, undefined, ids),
      });
    this.#listenLifecycle();
    const pageViews = cfg.features?.pageViews !== false && this.#analyticsAllowed;
    if (pageViews || this.#tracing) this.#instrumentRouting(pageViews);
    this.#instrumentErrors();
  }

  // ---------- public API ----------
  pageView(path?: string): void {
    if (!this.#analyticsAllowed || typeof location === 'undefined') return;
    const route = path ?? this.#currentRoute();
    if (this.#excluded(route)) return;
    const url = this.#absolute(route);
    const landing = this.#lastUrl === null;
    this.#lastUrl = url;
    this.#emit('PAGE_VIEW', {
      url,
      path: route.split('?')[0],
      title: typeof document !== 'undefined' ? document.title.slice(0, 512) : undefined,
      // Only the landing page carries the external referrer; later views are internal navigation.
      referrer: landing && typeof document !== 'undefined' && document.referrer ? document.referrer : undefined,
      screen: typeof screen !== 'undefined' ? `${screen.width}x${screen.height}` : undefined,
      language: typeof navigator !== 'undefined' ? navigator.language : undefined,
    });
  }

  track(name: string, properties?: Props): void {
    if (!this.#analyticsAllowed || this.cfg.features?.analytics === false || !name) return;
    this.#emit('CUSTOM_EVENT', {
      name: String(name).slice(0, 200),
      path: typeof location !== 'undefined' ? this.#currentRoute().split('?')[0] : undefined,
      properties: cleanProps(properties),
    });
  }

  log(severity: Severity, message: string, attributes?: Record<string, unknown>): void {
    this.#emit('LOG', { message: String(message).slice(0, 32_768) }, severity, attributes);
  }

  captureException(err: unknown, opts: CaptureOptions = {}): void {
    this.#captureError(toExceptions(err, this.#origin(), 'manual', opts.handled ?? true), opts);
  }

  captureMessage(message: string, level: 'warning' | 'error' | 'fatal' = 'error'): void {
    this.#captureError([{ type: 'Message', value: String(message).slice(0, 8192) }], { level });
  }

  addBreadcrumb(category: string, message?: string, data?: Record<string, unknown>): void {
    this.#crumbs.add({ category: String(category).slice(0, 64), ...(message ? { message: String(message) } : {}), ...(data ? { data: cleanProps(data as Props) } : {}) });
  }

  /** An opaque, non-personal user id (never an e-mail address or name). null clears it. */
  setUser(id: string | null): void {
    this.#userId = id ? String(id).slice(0, 256) : null;
  }

  setContext(key: string, value: Record<string, unknown> | null): void {
    if (value === null) delete this.#context[key];
    else this.#context[key] = cleanProps(value);
  }

  flush(): Promise<void> {
    return this.transport.flush();
  }

  close(): void {
    this.#tracing?.close();
    for (const fn of this.#cleanup) fn();
    this.#cleanup = [];
    this.transport.flushOnUnload();
  }

  // ---------- internals ----------
  #emit(type: Kind, data: Record<string, unknown>, severity?: Severity, attributes?: Record<string, unknown>, ids?: { timestamp: string; traceId: string; spanId: string }): void {
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    if (minute !== this.#minute) {
      this.#minute = minute;
      this.#countThisMinute = 0;
    }
    if (++this.#countThisMinute > (this.cfg.maxEventsPerMinute ?? 300)) return;

    const attrs: Record<string, unknown> = { ...cleanProps(attributes) };
    for (const [k, v] of Object.entries(this.#context)) attrs[`context.${k}`] = JSON.stringify(v);
    let event: OutgoingEvent | null = {
      schema_version: 1,
      event_id: uuid(),
      event_type: type,
      timestamp: ids?.timestamp ?? new Date(now).toISOString(),
      ...(ids ? { trace_id: ids.traceId, span_id: ids.spanId } : {}),
      ...(severity ? { severity } : {}),
      ...(this.cfg.applicationId ? { application_id: this.cfg.applicationId } : {}),
      ...(this.cfg.service ? { service: this.cfg.service } : {}),
      ...(this.cfg.environment ? { environment: this.cfg.environment } : {}),
      ...(this.cfg.release ? { release: this.cfg.release } : {}),
      ...(this.cfg.features?.sessions !== false ? { session_id: this.#sessions.current(now) } : {}),
      ...(Object.keys(attrs).length ? { attributes: attrs } : {}),
      data: Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)),
    };
    if (this.cfg.beforeSend) {
      try {
        event = this.cfg.beforeSend(event);
      } catch {
        /* a throwing hook must not break the host app */
      }
    }
    if (event) this.transport.push(event);
  }

  #origin(): string {
    return typeof location !== 'undefined' ? location.origin : '';
  }

  #captureError(exceptions: ExceptionPayload[], opts: CaptureOptions = {}): void {
    const first = exceptions[0];
    if (!first) return;
    const msg = `${first.type}: ${first.value ?? ''}`;
    if ((this.cfg.ignoreErrors ?? []).some((p) => (typeof p === 'string' ? msg.includes(p) : p.test(msg)))) return;
    // The same error thrown in a loop is reported once per second.
    const top = first.stacktrace?.frames[first.stacktrace.frames.length - 1];
    const key = `${msg}|${top?.filename}:${top?.lineno}`;
    const now = Date.now();
    if (key === this.#lastError.key && now - this.#lastError.at < 1000) return;
    this.#lastError = { key, at: now };
    const level = opts.level ?? 'error';
    this.#emit(
      'ERROR',
      {
        exceptions,
        breadcrumbs: this.#crumbs.snapshot(),
        ...(typeof location !== 'undefined' ? { request: { url: scrubUrl(location.href).slice(0, 2048) } } : {}),
        ...(this.#userId ? { user_id: this.#userId } : {}),
        level,
        ...(opts.tags ? { tags: cleanProps(opts.tags) } : {}),
        ...(opts.fingerprint ? { fingerprint: opts.fingerprint } : {}),
      },
      level === 'fatal' ? 'FATAL' : level === 'warning' ? 'WARN' : 'ERROR',
    );
    this.#crumbs.add({ category: 'error', level: 'error', message: msg.slice(0, 200) });
  }

  /** Global error handlers, failed-request reporting and breadcrumbs. Everything is undone by close(). */
  #instrumentErrors(): void {
    if (typeof window === 'undefined') return;
    const f = this.cfg.features ?? {};
    const on = <K extends keyof WindowEventMap>(type: K, fn: (e: WindowEventMap[K]) => void, capture = false) => {
      const h = (e: WindowEventMap[K]) => {
        try {
          fn(e);
        } catch {
          /* never break the page */
        }
      };
      window.addEventListener(type, h, capture);
      this.#cleanup.push(() => window.removeEventListener(type, h, capture));
    };
    on(
      'error',
      (e) => {
        const target = e.target as Element | null;
        if (target && target !== (window as unknown) && target.tagName) {
          if (f.resourceErrors === false) return;
          const src = (target as HTMLScriptElement).src || (target as HTMLLinkElement).href || '';
          this.#captureError([{ type: 'ResourceError', value: `Failed to load ${target.tagName.toLowerCase()} ${scrubUrl(src)}`, mechanism: { type: 'resource', handled: true } }]);
        } else if (f.errors !== false) {
          const ev = e as ErrorEvent;
          this.#captureError(
            ev.error
              ? toExceptions(ev.error, this.#origin(), 'onerror', false)
              : [{ type: 'Error', value: ev.message || 'Script error', mechanism: { type: 'onerror', handled: false }, ...(ev.filename ? { stacktrace: { frames: [{ filename: scrubUrl(ev.filename), lineno: ev.lineno, colno: ev.colno, in_app: true }] } } : {}) }],
            { level: 'error' },
          );
        }
      },
      true,
    );
    if (f.errors !== false) on('unhandledrejection', (e) => this.#captureError(toExceptions(e.reason, this.#origin(), 'onunhandledrejection', false)));

    const crumbs = f.breadcrumbs !== false;
    if (crumbs) {
      on('click', (e) => this.#crumbs.add({ category: 'ui.click', message: describeElement(e.target as Element) }), true);
      for (const level of ['warn', 'error'] as const) {
        const original = console[level];
        const crumb = (b: Parameters<Breadcrumbs['add']>[0]) => this.#crumbs.add(b);
        const patched = function (this: Console, ...args: unknown[]) {
          try {
            crumb({ category: 'console', level, message: args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.message : safeJson(a))).join(' ').slice(0, 1024) });
          } catch {
            /* ignore */
          }
          return original.apply(this, args);
        };
        console[level] = patched;
        this.#cleanup.push(() => {
          if (console[level] === patched) console[level] = original;
        });
      }
    }
    if (crumbs || f.httpErrors !== false || this.#tracing) this.#instrumentHttp(crumbs, f.httpErrors !== false);
  }

  #onHttp(method: string, url: string, status: number, started: number, reportErrors: boolean, crumbs: boolean): void {
    const clean = scrubUrl(url).slice(0, 2048);
    if (crumbs) this.#crumbs.add({ category: 'http', level: status >= 400 || status === 0 ? 'error' : 'info', message: `${method} ${clean}`, data: { status, duration_ms: Math.round(now() - started) } });
    if (reportErrors && status >= 500)
      this.#captureError([{ type: 'HTTPError', value: `${method} ${clean.split('?')[0]} → ${status}`, mechanism: { type: 'http', handled: true } }], { fingerprint: ['http', method, clean.split('?')[0]!, String(status)] });
  }

  #instrumentHttp(crumbs: boolean, reportErrors: boolean): void {
    const ingest = this.cfg.endpoint.replace(/\/+$/, '');
    const own = (u: string) => u.startsWith(ingest);
    if (typeof fetch === 'function') {
      const original = fetch;
      const onHttp = (...a: Parameters<OnHttp>) => this.#onHttp(...a);
      const tracing = this.#tracing;
      const patched = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
        const method = (init?.method ?? (input as Request)?.method ?? 'GET').toUpperCase();
        const started = now();
        if (own(url)) return original.call(this as typeof globalThis, input, init);
        const t = tracing?.request(method, url);
        if (t?.traceparent) {
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
          if (!headers.has('traceparent')) headers.set('traceparent', t.traceparent);
          init = { ...init, headers };
        }
        const p = original.call(this as typeof globalThis, input, init);
        p.then(
          (r) => {
            t?.end(r.status);
            onHttp(method, url, r.status, started, reportErrors, crumbs);
          },
          () => {
            t?.end(0);
            onHttp(method, url, 0, started, false, crumbs);
          },
        ).catch(() => undefined);
        return p;
      } as typeof fetch;
      globalThis.fetch = patched;
      this.#cleanup.push(() => {
        if (globalThis.fetch === patched) globalThis.fetch = original;
      });
    }
    if (typeof XMLHttpRequest !== 'undefined') {
      const proto = XMLHttpRequest.prototype;
      const open = proto.open;
      const send = proto.send;
      const onHttp = (...a: Parameters<OnHttp>) => this.#onHttp(...a);
      const tracing = this.#tracing;
      type Tagged = XMLHttpRequest & { __m?: { method: string; url: string; started: number } };
      proto.open = function (this: Tagged, method: string, url: string | URL, ...rest: unknown[]) {
        this.__m = { method: String(method).toUpperCase(), url: String(url), started: 0 };
        return (open as (...a: unknown[]) => void).call(this, method, url, ...rest);
      } as typeof proto.open;
      proto.send = function (this: Tagged, body?: Document | XMLHttpRequestBodyInit | null) {
        const m = this.__m;
        if (m && !own(m.url)) {
          m.started = now();
          const t = tracing?.request(m.method, m.url);
          if (t?.traceparent)
            try {
              this.setRequestHeader('traceparent', t.traceparent);
            } catch {
              /* not open */
            }
          this.addEventListener('loadend', () => {
            try {
              t?.end(this.status);
              onHttp(m.method, m.url, this.status, m.started, reportErrors && this.status !== 0, crumbs);
            } catch {
              /* ignore */
            }
          });
        }
        return send.call(this, body);
      };
      this.#cleanup.push(() => {
        proto.open = open;
        proto.send = send;
      });
    }
  }

  #currentRoute(): string {
    if (this.cfg.hashRouting) return (location.hash.replace(/^#/, '') || '/') ;
    return location.pathname + location.search;
  }

  #absolute(route: string): string {
    return this.cfg.hashRouting ? `${location.origin}${location.pathname}#${route}` : `${location.origin}${route}`;
  }

  #excluded(route: string): boolean {
    const path = route.split('?')[0]!;
    return (this.cfg.excludePaths ?? []).some((p) => (typeof p === 'string' ? path.startsWith(p) : p.test(path)));
  }

  /** SPA support: wrap history.pushState/replaceState and listen to popstate/hashchange. */
  #instrumentRouting(pageViews: boolean): void {
    if (typeof history === 'undefined' || typeof window === 'undefined') return;
    let last = this.#currentRoute();
    const onChange = () => {
      const now = this.#currentRoute();
      if (now === last) return;
      // A query-only change is not a new route for performance purposes.
      if (now.split('?')[0] !== last.split('?')[0]) this.#tracing?.navigation(now);
      last = now;
      this.#crumbs.add({ category: 'navigation', message: now });
      // Let the router update document.title first.
      if (pageViews) setTimeout(() => this.pageView(now), 0);
    };
    const wrap = (name: 'pushState' | 'replaceState') => {
      const original = history[name];
      const patched = function (this: History, ...args: Parameters<History['pushState']>) {
        const r = original.apply(this, args);
        try {
          onChange();
        } catch {
          /* never break navigation */
        }
        return r;
      };
      history[name] = patched;
      this.#cleanup.push(() => {
        if (history[name] === patched) history[name] = original;
      });
    };
    wrap('pushState');
    wrap('replaceState');
    window.addEventListener('popstate', onChange);
    window.addEventListener('hashchange', onChange);
    this.#cleanup.push(() => {
      window.removeEventListener('popstate', onChange);
      window.removeEventListener('hashchange', onChange);
    });
    if (!pageViews) return;
    if (document.readyState === 'loading') {
      const ready = () => this.pageView(last);
      document.addEventListener('DOMContentLoaded', ready, { once: true });
    } else this.pageView(last);
  }

  #listenLifecycle(): void {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const hidden = () => document.visibilityState === 'hidden' && this.transport.flushOnUnload();
    const hide = () => this.transport.flushOnUnload();
    const online = () => void this.transport.flush();
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', hide);
    window.addEventListener('online', online);
    this.#cleanup.push(() => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('online', online);
    });
  }
}

export interface CaptureOptions {
  handled?: boolean;
  level?: 'warning' | 'error' | 'fatal';
  tags?: Props;
  /** Overrides grouping; "{{default}}" stands for the automatic fingerprint. */
  fingerprint?: string[];
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}
