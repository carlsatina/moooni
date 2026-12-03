import { scopeFromHeaders, storage } from '../context.ts';
import type { NodeClient } from '../client.ts';

interface FReq { method: string; url: string; headers: Record<string, string | string[] | undefined>; routeOptions?: { url?: string } }
interface FReply { statusCode: number; header(k: string, v: string): unknown }
interface FInstance {
  addHook(name: 'onRequest', fn: (req: FReq, reply: FReply, done: () => void) => void): unknown;
  addHook(name: 'onError', fn: (req: FReq, reply: FReply, err: Error & { statusCode?: number }, done: () => void) => void): unknown;
  addHook(name: 'onResponse', fn: (req: FReq, reply: FReply, done: () => void) => void): unknown;
}

/**
 * Fastify plugin: `app.register(fastifyIntegration(() => client))`. Request context for logs and errors,
 * `x-request-id` echo, and reporting of 5xx errors with the route template.
 */
export function fastifyIntegration(get: () => NodeClient | null) {
  const plugin = (app: FInstance, _opts: unknown, done: () => void) => {
    app.addHook('onRequest', (req, reply, next) => {
      const scope = scopeFromHeaders(req.headers, req.method, req.url.split('?')[0]);
      if (req.routeOptions?.url) scope.request = { ...scope.request, route: req.routeOptions.url };
      reply.header('x-request-id', scope.requestId!);
      storage.enterWith(scope);
      next();
    });
    app.addHook('onError', (req, _reply, err, next) => {
      if ((err.statusCode ?? 500) >= 500) get()?.captureException(err, { handled: false, tags: { 'http.status_code': err.statusCode ?? 500 } });
      next();
    });
    app.addHook('onResponse', (req, reply, next) => {
      get()?.addBreadcrumb('http.server', `${req.method} ${req.routeOptions?.url ?? req.url.split('?')[0]} → ${reply.statusCode}`);
      next();
    });
    done();
  };
  // Apply to the whole application, not an encapsulated child context.
  (plugin as unknown as Record<symbol, boolean>)[Symbol.for('skip-override')] = true;
  return plugin;
}
