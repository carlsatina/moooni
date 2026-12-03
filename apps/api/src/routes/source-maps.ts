import { createHash } from 'node:crypto';
import { Type } from '@fastify/type-provider-typebox';
import { AppError, notFound } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const SourceMap = Type.Object({
  id: Uuid,
  release: Type.String(),
  name: Type.String(),
  size: Type.Integer(),
  sha256: Type.String(),
  createdAt: DateTime,
});
type Row = { id: string; release: string; name: string; size: number; sha256: string; createdAt: Date };
const view = (r: Row) => ({ id: r.id, release: r.release, name: r.name, size: r.size, sha256: r.sha256, createdAt: r.createdAt.toISOString() });

/** `~/assets/app.js` or an absolute http(s) URL of the minified file, without query string or fragment. */
export function normalizeArtifactName(raw: string): string | null {
  const n = raw.trim().split(/[?#]/)[0]!;
  if (n.length > 1024) return null;
  if (/^~\/\S+$/.test(n)) return n;
  if (/^https?:\/\/[^/\s]+\/\S*$/i.test(n)) return n;
  return null;
}

function validateSourceMap(buf: Buffer): void {
  let m: unknown;
  try {
    m = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new AppError('VALIDATION_FAILED', 'The body is not valid JSON');
  }
  const o = m as { version?: unknown; mappings?: unknown; sources?: unknown; sections?: unknown };
  const plain = typeof o?.mappings === 'string' && Array.isArray(o.sources);
  const indexed = Array.isArray(o?.sections);
  if (o?.version !== 3 || !(plain || indexed)) throw new AppError('VALIDATION_FAILED', 'The body is not a version 3 source map');
}

/**
 * Source maps, uploaded per release by CI (`moooni-cli sourcemaps upload`) with an Admin API key or a session.
 * The worker uses them to turn minified browser frames into original files and lines before grouping.
 */
export async function sourceMapRoutes(app: App, s: Services): Promise<void> {
  // Raw upload: an encapsulated context with its own body parser and size limit.
  await app.register(async (child) => {
    const a = child as unknown as App;
    a.removeContentTypeParser(['application/json']);
    a.addContentTypeParser(
      ['application/json', 'application/octet-stream'],
      { parseAs: 'buffer', bodyLimit: s.config.artifacts.maxSourceMapBytes },
      (_req, body, done) => done(null, body),
    );
    a.post(
      '/projects/:projectId/source-maps',
      {
        bodyLimit: s.config.artifacts.maxSourceMapBytes,
        schema: {
          tags: ['source-maps'],
          description:
            'Upload one source map (the raw `.map` file as the body, `application/octet-stream` or `application/json`). ' +
            '`name` is the URL of the minified file it belongs to: `~/assets/app.js` matches any host, or a full URL. ' +
            'Uploading the same release + name again replaces the map.',
          params: IdParams('projectId'),
          querystring: Type.Object({
            release: Type.String({ minLength: 1, maxLength: 200 }),
            name: Type.String({ minLength: 3, maxLength: 1100 }),
          }),
          response: { 201: Type.Object({ data: SourceMap }), ...errorResponses },
        },
      },
      async (req, reply) => {
        const { project } = await projectAccess(req, s, req.params.projectId, 'release:manage');
        const name = normalizeArtifactName(req.query.name);
        if (!name) throw new AppError('VALIDATION_FAILED', '`name` must be `~/path/to/file.js` or an absolute http(s) URL');
        const body = req.body as Buffer;
        if (!Buffer.isBuffer(body) || body.length === 0) throw new AppError('VALIDATION_FAILED', 'Empty body');
        validateSourceMap(body);
        const sha256 = createHash('sha256').update(body).digest('hex');
        // Content-addressed: identical maps across releases are stored once.
        const storageKey = `${project.organizationId}/${project.id}/sourcemaps/${sha256}.map`;
        await s.artifacts.put(storageKey, body);
        const where = { projectId_release_name: { projectId: project.id, release: req.query.release, name } };
        const previous = await s.prisma.sourceMapArtifact.findUnique({ where });
        const row = await s.prisma.sourceMapArtifact.upsert({
          where,
          create: { organizationId: project.organizationId, projectId: project.id, release: req.query.release, name, size: body.length, sha256, storageKey },
          update: { size: body.length, sha256, storageKey, createdAt: new Date() },
        });
        if (previous && previous.storageKey !== storageKey) await deleteIfUnreferenced(s, previous.storageKey);
        return reply.code(201).send({ data: view(row) });
      },
    );
  });

  app.get(
    '/projects/:projectId/source-maps',
    {
      schema: {
        tags: ['source-maps'],
        params: IdParams('projectId'),
        querystring: Type.Object({ release: Type.Optional(Type.String({ maxLength: 200 })) }),
        response: { 200: Type.Object({ data: Type.Array(SourceMap), releases: Type.Array(Type.String()) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:read');
      const [rows, releases] = await Promise.all([
        s.prisma.sourceMapArtifact.findMany({
          where: { projectId: project.id, ...(req.query.release ? { release: req.query.release } : {}) },
          orderBy: [{ createdAt: 'desc' }, { name: 'asc' }],
          take: 500,
        }),
        s.prisma.sourceMapArtifact.findMany({
          where: { projectId: project.id },
          distinct: ['release'],
          select: { release: true },
          orderBy: { release: 'desc' },
          take: 100,
        }),
      ]);
      return { data: rows.map(view), releases: releases.map((r) => r.release) };
    },
  );

  app.delete(
    '/source-maps/:sourceMapId',
    { schema: { tags: ['source-maps'], params: IdParams('sourceMapId'), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const row = await s.prisma.sourceMapArtifact.findUnique({ where: { id: req.params.sourceMapId } });
      if (!row) throw notFound('Source map');
      await projectAccess(req, s, row.projectId, 'release:manage').catch((err) => {
        throw err instanceof AppError && err.code === 'NOT_FOUND' ? notFound('Source map') : err;
      });
      await s.prisma.sourceMapArtifact.delete({ where: { id: row.id } });
      await deleteIfUnreferenced(s, row.storageKey);
      await audit(s.prisma, req, {
        organizationId: row.organizationId,
        action: 'source_map.deleted',
        targetType: 'project',
        targetId: row.projectId,
        metadata: { release: row.release, name: row.name },
      });
      return reply.code(204).send(null);
    },
  );
}

async function deleteIfUnreferenced(s: Services, storageKey: string): Promise<void> {
  if ((await s.prisma.sourceMapArtifact.count({ where: { storageKey } })) === 0) await s.artifacts.delete(storageKey);
}
