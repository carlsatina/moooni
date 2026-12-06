import AjvCompiler from '@fastify/ajv-compiler';

type AjvPlugins = NonNullable<Parameters<ReturnType<typeof AjvCompiler>>[1]>['plugins'];
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify, { type FastifyBaseLogger, type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import fastifyStatic from '@fastify/static';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { AppError, uuidv7 } from '@moooni/shared';
import type { App, Services } from './types.ts';
import { registerAuth } from './plugins/auth.ts';
import { authRoutes } from './routes/auth.ts';
import { ssoRoutes } from './routes/sso.ts';
import { mfaRoutes } from './routes/mfa.ts';
import { brandingRoutes } from './routes/branding.ts';
import { BrandingService, brandIndexHtml } from './services/branding.ts';
import { organizationRoutes } from './routes/organizations.ts';
import { projectRoutes } from './routes/projects.ts';
import { apiKeyRoutes } from './routes/api-keys.ts';
import { auditRoutes } from './routes/audit.ts';
import { telemetryRoutes } from './routes/telemetry.ts';
import { analyticsRoutes } from './routes/analytics.ts';
import { issueRoutes } from './routes/issues.ts';
import { savedQueryRoutes } from './routes/saved-queries.ts';
import { dashboardRoutes } from './routes/dashboard.ts';
import { sourceMapRoutes } from './routes/source-maps.ts';
import { infrastructureRoutes } from './routes/infrastructure.ts';
import { uptimeRoutes } from './routes/uptime.ts';
import { statusPageRoutes } from './routes/status-pages.ts';
import { appMetricRoutes } from './routes/app-metrics.ts';
import { alertRoutes } from './routes/alerts.ts';
import { performanceRoutes } from './routes/performance.ts';
import { adminRoutes } from './routes/admin.ts';
import { adminUserRoutes } from './routes/admin-users.ts';
import { usageRoutes } from './routes/usage.ts';
import { retentionRoutes } from './routes/retention.ts';
import { invitationRoutes } from './routes/invitations.ts';
import { passwordResetRoutes } from './routes/password-reset.ts';
import { smtpMailer } from '@moooni/notifications';

export interface BuildOptions {
  /** Mounts extra routes at the root (used to co-host ingestion in the lightweight profile). */
  mountExtra?: (app: App) => Promise<void>;
  /** Expose /api/docs (Swagger UI). */
  docs?: boolean;
  /** How long branding is cached per process (default 10 s; tests use 0). */
  brandingCacheMs?: number;
}

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Content Security Policy of the web app: scripts only from this origin (no inline scripts, no eval), no plugins, no
 * framing, API calls only to this origin. Styles allow inline attributes (component libraries set them); images allow
 * data: URIs (icons).
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export async function buildApp(s: Services, opts: BuildOptions = {}): Promise<App> {
  const brand = new BrandingService(s.prisma, opts.brandingCacheMs);
  // Account e-mails (ADR 0037): the injected mailer (tests), else SMTP from the configuration, else none.
  const mailer = s.mailer !== undefined ? s.mailer : smtpMailer({ smtpUrl: s.config.smtp.url, smtpFrom: s.config.smtp.from });
  const app = Fastify({
    loggerInstance: s.logger as FastifyBaseLogger,
    trustProxy: s.config.trustProxy,
    bodyLimit: 1024 * 1024,
    requestIdHeader: false,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && REQUEST_ID_RE.test(h) ? h : uuidv7();
    },
    // Query strings and path parameters are text, so they are coerced to the schema's types; JSON bodies already carry
    // types and are not coerced (coercion turned `null` into 0 or "" in nullable body fields).
    schemaController: {
      compilersFactory: {
        buildValidator: (externalSchemas, ajvOpts) => {
          const plugins = (ajvOpts as { plugins?: AjvPlugins } | undefined)?.plugins;
          const coercing = AjvCompiler()(externalSchemas, { plugins, customOptions: { removeAdditional: 'all', useDefaults: true, coerceTypes: 'array' } });
          const strict = AjvCompiler()(externalSchemas, { plugins, customOptions: { removeAdditional: 'all', useDefaults: true, coerceTypes: false } });
          return (route) => (route.httpPart === 'body' ? strict(route) : coercing(route));
        },
      },
    },
  }).withTypeProvider<TypeBoxTypeProvider>();

  const hsts = s.config.cookieSecure ? 'max-age=31536000' : null;
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
    // Security headers on every response (docs/security.md, "HTTP headers").
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    reply.header('x-frame-options', 'DENY');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (hsts) reply.header('strict-transport-security', hsts);
    // The web app gets a strict CSP; Swagger UI (/api/docs) relies on inline scripts and keeps its own.
    const type = String(reply.getHeader('content-type') ?? '');
    if (type.startsWith('text/html') && !req.url.startsWith('/api/docs')) reply.header('content-security-policy', CSP);
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      if (err.retryAfterSec) reply.header('retry-after', String(err.retryAfterSec));
      return reply
        .code(err.statusCode)
        .send({ error: { code: err.code, message: err.message, details: err.details, requestId: req.id } });
    }
    const fe = err as FastifyError;
    if (fe.validation) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_FAILED', message: fe.message, details: fe.validation, requestId: req.id },
      });
    }
    if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) {
      const code =
        fe.statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : fe.statusCode === 404 ? 'NOT_FOUND' : 'BAD_REQUEST';
      return reply.code(fe.statusCode).send({ error: { code, message: fe.message, requestId: req.id } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply
      .code(500)
      .send({ error: { code: 'INTERNAL', message: 'Internal server error', requestId: req.id } });
  });

  await app.register(cookie);
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Moooni API',
        version: '1.0.0',
        description:
          'Management and query API. Ingestion endpoints are documented in docs/protocol/telemetry-v1.md.',
      },
      components: {
        securitySchemes: {
          session: { type: 'apiKey', in: 'cookie', name: 'moooni_session' },
          apiKey: { type: 'http', scheme: 'bearer' },
        },
      },
      security: [{ session: [] }, { apiKey: [] }],
    },
  });
  if (opts.docs !== false) await app.register(swaggerUi, { routePrefix: '/api/docs' });

  app.get('/health', { schema: { hide: true }, logLevel: 'silent' }, async () => ({ status: 'ok' }));
  app.get('/ready', { schema: { hide: true }, logLevel: 'silent' }, async (_req, reply) => {
    try {
      await s.pool.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });

  await app.register(
    async (api) => {
      const a = api as unknown as App;
      registerAuth(a, s);
      await authRoutes(a, s);
      await ssoRoutes(a, s, { passwordReset: mailer !== null });
      await passwordResetRoutes(a, s, brand, mailer);
      await invitationRoutes(a, s, brand, mailer);
      await mfaRoutes(a, s, brand);
      await brandingRoutes(a, s, brand);
      await organizationRoutes(a, s);
      await projectRoutes(a, s);
      await apiKeyRoutes(a, s);
      await auditRoutes(a, s);
      await telemetryRoutes(a, s);
      await analyticsRoutes(a, s);
      await issueRoutes(a, s);
      await savedQueryRoutes(a, s);
      await dashboardRoutes(a, s);
      await sourceMapRoutes(a, s);
      await infrastructureRoutes(a, s);
      await uptimeRoutes(a, s);
      await statusPageRoutes(a, s, brand);
      await alertRoutes(a, s, brand);
      await performanceRoutes(a, s);
      await appMetricRoutes(a, s);
      await adminRoutes(a, s);
      await adminUserRoutes(a, s);
      await usageRoutes(a, s);
      await retentionRoutes(a, s);
    },
    { prefix: '/api/v1' },
  );

  if (opts.mountExtra) await opts.mountExtra(app);

  const webDir = s.config.webDistDir ? resolve(s.config.webDistDir) : null;
  if (webDir && existsSync(resolve(webDir, 'index.html'))) {
    // index.html is never served as a static file: it gets the branding injected (ADR 0031).
    await app.register(fastifyStatic, { root: webDir, wildcard: false, maxAge: '1h', immutable: false, index: false, allowedPath: (p) => p !== '/index.html' });
    const indexHtml = readFileSync(resolve(webDir, 'index.html'), 'utf8');
    app.setNotFoundHandler(async (req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/'))
        return reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(brandIndexHtml(indexHtml, await brand.get()));
      return reply
        .code(404)
        .send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: req.id } });
    });
  } else {
    app.setNotFoundHandler((req, reply) =>
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found', requestId: req.id } }),
    );
  }

  return app as unknown as App;
}
