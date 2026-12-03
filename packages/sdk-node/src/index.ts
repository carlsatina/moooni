/**
 * Moooni Node.js SDK: errors, structured logs and request context.
 *
 *   import Monitor from '@arshii/monitor-node';
 *   Monitor.init({ endpoint: 'https://monitor.example.com', apiKey: process.env.MOOONI_KEY!, service: 'api', release: '1.4.2' });
 *   app.use(Monitor.expressRequestHandler());  …routes…  app.use(Monitor.expressErrorHandler());
 */
import { NodeClient, type CaptureOptions } from './client.ts';
import { expressErrorHandler, expressRequestHandler } from './integrations/express.ts';
import { fastifyIntegration } from './integrations/fastify.ts';
import { pinoStream } from './integrations/pino.ts';
import type { Level, NodeMonitorConfig, Severity } from './types.ts';
import type { Scope } from './context.ts';

export type { NodeMonitorConfig, OutgoingEvent, Severity, Level } from './types.ts';
export type { CaptureOptions } from './client.ts';
export { NodeClient } from './client.ts';

let client: NodeClient | null = null;
const get = () => client;

function safe<A extends unknown[], R>(fn: (c: NodeClient, ...a: A) => R, fallback: R) {
  return (...a: A): R => {
    if (!client) return fallback;
    try {
      return fn(client, ...a);
    } catch (err) {
      if (client.cfg.debug) console.warn('[moooni]', err);
      return fallback;
    }
  };
}

export const Monitor = {
  init(config: NodeMonitorConfig): NodeClient | null {
    try {
      if (!config?.endpoint || !config.apiKey) throw new Error('endpoint and apiKey are required');
      void client?.close(0);
      client = new NodeClient(config);
    } catch (err) {
      if (config?.debug) console.warn('[moooni] init failed', err);
      client = null;
    }
    return client;
  },
  captureException: safe((c, err: unknown, opts?: CaptureOptions) => c.captureException(err, opts), null),
  captureMessage: safe((c, message: string, level?: Level) => c.captureMessage(message, level), null),
  log: safe((c, severity: Severity, message: string, attributes?: Record<string, unknown>) => c.log(severity, message, attributes), undefined),
  debug: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('DEBUG', message, attributes), undefined),
  info: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('INFO', message, attributes), undefined),
  warn: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('WARN', message, attributes), undefined),
  error: safe((c, message: string, attributes?: Record<string, unknown>) => c.log('ERROR', message, attributes), undefined),
  addBreadcrumb: safe((c, category: string, message?: string, data?: Record<string, unknown>) => c.addBreadcrumb(category, message, data), undefined),
  setTag: safe((c, key: string, value: unknown) => c.setTag(key, value), undefined),
  setUser: safe((c, id: string | null) => c.setUser(id), undefined),
  /** Run a background job / script step with its own context (request id, breadcrumbs, tags). */
  withScope<T>(fn: () => T, scope?: Partial<Scope>): T {
    return client ? client.withScope(fn, scope) : fn();
  },
  flush: (timeoutMs?: number): Promise<boolean> => client?.flush(timeoutMs) ?? Promise.resolve(true),
  close: async (timeoutMs?: number): Promise<void> => {
    const c = client;
    client = null;
    await c?.close(timeoutMs);
  },
  expressRequestHandler: () => expressRequestHandler(get),
  expressErrorHandler: () => expressErrorHandler(get),
  fastify: () => fastifyIntegration(get),
  pinoStream: () => pinoStream(get),
};

export default Monitor;
