import { scopeFromHeaders, storage } from '../context.ts';
import type { NodeClient } from '../client.ts';

interface Req { method: string; originalUrl?: string; url: string; headers: Record<string, string | string[] | undefined>; route?: { path?: string }; baseUrl?: string }
interface Res { statusCode: number; setHeader(name: string, value: string): void; on(event: 'finish', fn: () => void): void }
type Next = (err?: unknown) => void;

/**
 * Express request context: install first. Every log and error inside the request carries its request id and
 * W3C trace id; the request id is echoed in `x-request-id`.
 */
export function expressRequestHandler(get: () => NodeClient | null) {
  return (req: Req, res: Res, next: Next) => {
    const scope = scopeFromHeaders(req.headers, req.method, stripQuery(req.originalUrl ?? req.url));
    try {
      res.setHeader('x-request-id', scope.requestId!);
    } catch {
      /* headers already sent */
    }
    storage.run(scope, () => {
      res.on('finish', () => {
        const route = req.route?.path ? `${req.baseUrl ?? ''}${req.route.path}` : undefined;
        if (route) scope.request = { ...scope.request, route };
        get()?.addBreadcrumb('http.server', `${req.method} ${route ?? scope.request?.url} → ${res.statusCode}`);
      });
      next();
    });
  };
}

/** Express error middleware: install after your routes. Reports 5xx errors and passes them on. */
export function expressErrorHandler(get: () => NodeClient | null) {
  return (err: unknown, req: Req, res: Res, next: Next) => {
    const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode ?? 500;
    if (status >= 500) {
      const scope = storage.getStore();
      if (scope && req.route?.path) scope.request = { ...scope.request, route: `${req.baseUrl ?? ''}${req.route.path}` };
      get()?.captureException(err, { handled: false, tags: { 'http.status_code': status } });
    }
    next(err);
  };
}

const stripQuery = (u: string) => u.split('?')[0]!;
