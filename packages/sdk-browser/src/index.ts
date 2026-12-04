/**
 * Moooni browser SDK. Framework-independent; every public method is safe to call before init()
 * and never throws into the host application.
 *
 *   import Monitor from '@moooni/browser';
 *   Monitor.init({ endpoint: 'https://monitor.example.com', apiKey: 'mk_pub_…' });
 *   Monitor.track('checkout_completed', { amount: 500 });
 */
import { Client, type CaptureOptions } from './client';
import type { MonitorConfig, Props, Severity } from './types';

export type { MonitorConfig, OutgoingEvent, Props, Severity } from './types';
export type { CaptureOptions } from './client';

let client: Client | null = null;

function safe<A extends unknown[], R>(fn: (c: Client, ...args: A) => R, fallback: R) {
  return (...args: A): R => {
    if (!client) return fallback;
    try {
      return fn(client, ...args);
    } catch (err) {
      if (client.cfg.debug) console.warn('[moooni]', err);
      return fallback;
    }
  };
}

export const Monitor = {
  init(config: MonitorConfig): void {
    try {
      if (!config?.endpoint || !config.apiKey) throw new Error('endpoint and apiKey are required');
      client?.close();
      client = new Client(config);
    } catch (err) {
      if (config?.debug) console.warn('[moooni] init failed', err);
    }
  },
  /** Record a page view manually (automatic tracking covers most apps). */
  pageView: safe((c, path?: string) => c.pageView(path), undefined),
  track: safe((c, name: string, properties?: Props) => c.track(name, properties), undefined),
  log: safe((c, severity: Severity, message: string, attributes?: Record<string, unknown>) => c.log(severity, message, attributes), undefined),
  debug: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('DEBUG', message, attributes), undefined),
  info: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('INFO', message, attributes), undefined),
  warn: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('WARN', message, attributes), undefined),
  error: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('ERROR', message, attributes), undefined),
  /** Report an error you caught yourself. */
  captureException: safe((c, err: unknown, opts?: CaptureOptions) => c.captureException(err, opts), undefined),
  captureMessage: safe((c, message: string, level?: 'warning' | 'error' | 'fatal') => c.captureMessage(message, level), undefined),
  addBreadcrumb: safe((c, category: string, message?: string, data?: Record<string, unknown>) => c.addBreadcrumb(category, message, data), undefined),
  /** Opaque user id for "users affected" counts. Never pass e-mail addresses or names. */
  setUser: safe((c, id: string | null) => c.setUser(id), undefined),
  setContext: safe((c, key: string, value: Record<string, unknown> | null) => c.setContext(key, value), undefined),
  flush: safe((c) => c.flush(), Promise.resolve()),
  /** Stop automatic instrumentation and hand pending events to sendBeacon. */
  close(): void {
    try {
      client?.close();
    } catch {
      /* ignore */
    }
    client = null;
  },
};

export default Monitor;
