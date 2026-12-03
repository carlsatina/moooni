import type { MonitorConfig, OutgoingEvent, Props, Severity } from './types';
import { Transport } from './transport';
import { Sessions } from './session';
import { cleanProps, uuid } from './util';

type Kind = OutgoingEvent['event_type'];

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
    this.#listenLifecycle();
    if (cfg.features?.pageViews !== false && this.#analyticsAllowed) this.#instrumentRouting();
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

  setContext(key: string, value: Record<string, unknown> | null): void {
    if (value === null) delete this.#context[key];
    else this.#context[key] = cleanProps(value);
  }

  flush(): Promise<void> {
    return this.transport.flush();
  }

  close(): void {
    for (const fn of this.#cleanup) fn();
    this.#cleanup = [];
    this.transport.flushOnUnload();
  }

  // ---------- internals ----------
  #emit(type: Kind, data: Record<string, unknown>, severity?: Severity, attributes?: Record<string, unknown>): void {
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
      timestamp: new Date(now).toISOString(),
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
  #instrumentRouting(): void {
    if (typeof history === 'undefined' || typeof window === 'undefined') return;
    let last = this.#currentRoute();
    const onChange = () => {
      const now = this.#currentRoute();
      if (now === last) return;
      last = now;
      // Let the router update document.title first.
      setTimeout(() => this.pageView(now), 0);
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
