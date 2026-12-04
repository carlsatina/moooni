import { Type } from '@fastify/type-provider-typebox';
import { AppError, notFound } from '@moooni/shared';
import type { FastifyRequest } from 'fastify';
import type { App, Services } from '../types.ts';
import {
  ApiKey,
  ApiKeyTypeSchema,
  DataOf,
  IdParams,
  ListOf,
  Nullable,
  errorResponses,
  iso,
} from '../schemas.ts';
import { orgAccess, orgScope } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';
import { INGEST_KEY_TYPES, generateApiKey } from '../services/api-keys.ts';

const Origin = Type.String({ pattern: '^https?://[^/\\s]+$', maxLength: 255 });
const SELECT = {
  id: true,
  organizationId: true,
  projectId: true,
  applicationId: true,
  type: true,
  name: true,
  prefix: true,
  allowedOrigins: true,
  rateLimitPerSec: true,
  createdAt: true,
  lastUsedAt: true,
  expiresAt: true,
  revokedAt: true,
} as const;

export async function apiKeyRoutes(app: App, s: Services): Promise<void> {
  const loadKey = async (req: FastifyRequest, id: string) => {
    const k = await s.prisma.apiKey.findUnique({ where: { id }, select: SELECT });
    if (!k) throw notFound('API key');
    await orgAccess(req, s, k.organizationId, 'apikey:manage').catch((err) => {
      throw err instanceof AppError && err.code === 'NOT_FOUND' ? notFound('API key') : err;
    });
    return k;
  };

  app.get(
    '/organizations/:orgId/api-keys',
    {
      schema: {
        tags: ['api-keys'],
        params: IdParams('orgId'),
        querystring: Type.Object({
          projectId: Type.Optional(Type.String({ format: 'uuid' })),
          includeRevoked: Type.Optional(Type.Boolean()),
        }),
        response: { 200: ListOf(ApiKey), ...errorResponses },
      },
    },
    async (req) => {
      const scope = await orgScope(req, s, req.params.orgId, 'apikey:read');
      if (req.query.projectId && !scope.inScope(req.query.projectId)) throw notFound('Project');
      const rows = await s.prisma.apiKey.findMany({
        where: {
          organizationId: req.params.orgId,
          // Members limited to some projects see those projects' keys only (no organization-wide keys).
          ...scope.where(),
          ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
          ...(req.query.includeRevoked ? {} : { revokedAt: null }),
        },
        select: SELECT,
        orderBy: { createdAt: 'desc' },
        take: 1000,
      });
      return { data: rows.map(iso), nextCursor: null };
    },
  );

  app.post(
    '/organizations/:orgId/api-keys',
    {
      schema: {
        tags: ['api-keys'],
        description:
          'Create a key. The full token is returned once and never stored. Ingestion keys (BROWSER_INGEST, SERVER_INGEST, AGENT) require projectId; ADMIN_API and READ_ONLY keys are organization-wide.',
        params: IdParams('orgId'),
        body: Type.Object({
          name: Type.String({ minLength: 1, maxLength: 100 }),
          type: ApiKeyTypeSchema,
          projectId: Type.Optional(Type.String({ format: 'uuid' })),
          applicationId: Type.Optional(Type.String({ format: 'uuid' })),
          allowedOrigins: Type.Optional(Type.Array(Origin, { maxItems: 50 })),
          rateLimitPerSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
          expiresAt: Type.Optional(Type.String({ format: 'date-time' })),
        }),
        response: { 201: Type.Object({ data: ApiKey, token: Type.String() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const b = req.body;
      await orgAccess(req, s, req.params.orgId, 'apikey:manage');
      const ingest = INGEST_KEY_TYPES.has(b.type);
      if (ingest && !b.projectId)
        throw new AppError('VALIDATION_FAILED', 'projectId is required for ingestion keys');
      if (!ingest && (b.projectId || b.applicationId))
        throw new AppError('VALIDATION_FAILED', 'Management keys are organization-wide');
      if (b.allowedOrigins?.length && b.type !== 'BROWSER_INGEST')
        throw new AppError('VALIDATION_FAILED', 'allowedOrigins only applies to browser keys');
      if (b.projectId) {
        const p = await s.prisma.project.findFirst({
          where: { id: b.projectId, organizationId: req.params.orgId },
        });
        if (!p) throw notFound('Project');
      }
      if (b.applicationId) {
        const a = await s.prisma.application.findFirst({
          where: { id: b.applicationId, projectId: b.projectId },
        });
        if (!a) throw notFound('Application');
      }
      if (b.expiresAt && new Date(b.expiresAt) <= new Date())
        throw new AppError('VALIDATION_FAILED', 'expiresAt must be in the future');
      const gen = generateApiKey(b.type);
      const key = await s.prisma.apiKey.create({
        data: {
          organizationId: req.params.orgId,
          projectId: b.projectId ?? null,
          applicationId: b.applicationId ?? null,
          type: b.type,
          name: b.name,
          prefix: gen.prefix,
          secretHash: gen.secretHash,
          allowedOrigins: b.allowedOrigins ?? [],
          rateLimitPerSec: b.rateLimitPerSec ?? 1000,
          expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
          createdById: req.principal?.kind === 'user' ? req.principal.userId : null,
        },
        select: SELECT,
      });
      await audit(s.prisma, req, {
        organizationId: key.organizationId,
        action: 'api_key.created',
        targetType: 'api_key',
        targetId: key.id,
        metadata: { type: key.type, name: key.name },
      });
      return reply.code(201).send({ data: iso(key), token: gen.token });
    },
  );

  app.patch(
    '/api-keys/:keyId',
    {
      schema: {
        tags: ['api-keys'],
        params: IdParams('keyId'),
        body: Type.Object({
          name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
          allowedOrigins: Type.Optional(Type.Array(Origin, { maxItems: 50 })),
          rateLimitPerSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
          expiresAt: Type.Optional(Nullable(Type.String({ format: 'date-time' }))),
        }),
        response: { 200: DataOf(ApiKey), ...errorResponses },
      },
    },
    async (req) => {
      const k = await loadKey(req, req.params.keyId);
      if (req.body.allowedOrigins?.length && k.type !== 'BROWSER_INGEST')
        throw new AppError('VALIDATION_FAILED', 'allowedOrigins only applies to browser keys');
      const { expiresAt, ...rest } = req.body;
      const u = await s.prisma.apiKey.update({
        where: { id: k.id },
        data: {
          ...rest,
          ...(expiresAt !== undefined ? { expiresAt: expiresAt ? new Date(expiresAt) : null } : {}),
        },
        select: SELECT,
      });
      await audit(s.prisma, req, {
        organizationId: k.organizationId,
        action: 'api_key.updated',
        targetType: 'api_key',
        targetId: k.id,
        metadata: req.body,
      });
      return { data: iso(u) };
    },
  );

  app.post(
    '/api-keys/:keyId/revoke',
    {
      schema: {
        tags: ['api-keys'],
        params: IdParams('keyId'),
        response: { 200: DataOf(ApiKey), ...errorResponses },
      },
    },
    async (req) => {
      const k = await loadKey(req, req.params.keyId);
      const u = await s.prisma.apiKey.update({
        where: { id: k.id },
        data: { revokedAt: k.revokedAt ?? new Date() },
        select: SELECT,
      });
      await audit(s.prisma, req, {
        organizationId: k.organizationId,
        action: 'api_key.revoked',
        targetType: 'api_key',
        targetId: k.id,
      });
      return { data: iso(u) };
    },
  );

  app.post(
    '/api-keys/:keyId/rotate',
    {
      schema: {
        tags: ['api-keys'],
        description:
          'Issue a replacement key with identical settings. The old key keeps working for graceHours (default 0 = revoked now).',
        params: IdParams('keyId'),
        body: Type.Object({ graceHours: Type.Optional(Type.Integer({ minimum: 0, maximum: 168 })) }),
        response: { 201: Type.Object({ data: ApiKey, token: Type.String() }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const k = await loadKey(req, req.params.keyId);
      if (k.revokedAt) throw new AppError('CONFLICT', 'Cannot rotate a revoked key');
      const gen = generateApiKey(k.type);
      const grace = req.body.graceHours ?? 0;
      const created = await s.prisma.$transaction(async (tx) => {
        const n = await tx.apiKey.create({
          data: {
            organizationId: k.organizationId,
            projectId: k.projectId,
            applicationId: k.applicationId,
            type: k.type,
            name: k.name,
            prefix: gen.prefix,
            secretHash: gen.secretHash,
            allowedOrigins: k.allowedOrigins,
            rateLimitPerSec: k.rateLimitPerSec,
            expiresAt: k.expiresAt,
            createdById: req.principal?.kind === 'user' ? req.principal.userId : null,
          },
          select: SELECT,
        });
        await tx.apiKey.update({
          where: { id: k.id },
          data:
            grace > 0 ? { expiresAt: new Date(Date.now() + grace * 3_600_000) } : { revokedAt: new Date() },
        });
        return n;
      });
      await audit(s.prisma, req, {
        organizationId: k.organizationId,
        action: 'api_key.rotated',
        targetType: 'api_key',
        targetId: k.id,
        metadata: { newKeyId: created.id, graceHours: grace },
      });
      return reply.code(201).send({ data: iso(created), token: gen.token });
    },
  );
}
