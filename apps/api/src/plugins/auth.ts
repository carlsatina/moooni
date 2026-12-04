import type { FastifyRequest } from 'fastify';
import {
  AppError,
  forbidden,
  notFound,
  roleHas,
  sha256Hex,
  unauthenticated,
  type Permission,
} from '@moooni/shared';
import type { OrgRole } from '@moooni/database';
import type { App, Principal, Services } from '../types.ts';
import { SESSION_COOKIE } from '../services/sessions.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Reachable without a session or API key (setup, login, logout). */
    public?: boolean;
  }
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const TOUCH_INTERVAL_MS = 5 * 60_000;

/** Resolves the caller (session cookie or management API key) and enforces CSRF for cookie sessions. */
export function registerAuth(app: App, s: Services): void {
  app.decorateRequest('principal', null);

  app.addHook('onRequest', async (req: FastifyRequest) => {
    req.principal = null;
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      const key = await s.prisma.apiKey.findUnique({
        where: { secretHash: sha256Hex(auth.slice(7).trim()) },
      });
      if (
        !key ||
        key.revokedAt ||
        (key.expiresAt && key.expiresAt <= new Date()) ||
        (key.type !== 'ADMIN_API' && key.type !== 'READ_ONLY')
      )
        throw unauthenticated('Invalid, expired or revoked API key');
      req.principal = {
        kind: 'apiKey',
        apiKeyId: key.id,
        organizationId: key.organizationId,
        role: key.type === 'ADMIN_API' ? 'ADMIN' : 'VIEWER',
      };
      if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000)
        void s.prisma.apiKey
          .update({ where: { id: key.id }, data: { lastUsedAt: new Date() } })
          .catch(() => {});
      return;
    }
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return;
    const session = await s.prisma.session.findUnique({
      where: { id: sha256Hex(token) },
      include: { user: true },
    });
    if (!session || session.expiresAt <= new Date() || session.user.disabledAt) return;
    req.principal = {
      kind: 'user',
      userId: session.userId,
      email: session.user.email,
      name: session.user.name,
      isSuperAdmin: session.user.isSuperAdmin,
      sessionId: session.id,
      csrfToken: session.csrfToken,
    };
    if (Date.now() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS)
      void s.prisma.session
        .update({ where: { id: session.id }, data: { lastSeenAt: new Date() } })
        .catch(() => {});
  });

  // Default deny and CSRF, before the body is read: every route needs a caller unless it is marked
  // `config: { public: true }` (setup, login, logout), so a handler that forgets its own check is still protected.
  app.addHook('onRequest', async (req: FastifyRequest) => {
    if (!req.routeOptions.url) return; // unknown route: 404
    if (!req.principal && !req.routeOptions.config?.public) throw unauthenticated();
    const p = req.principal;
    if (p?.kind === 'user' && UNSAFE.has(req.method)) {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || header !== p.csrfToken)
        throw new AppError('FORBIDDEN', 'Missing or invalid CSRF token');
    }
  });
}

export function requirePrincipal(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthenticated();
  return req.principal;
}

export function requireUser(req: FastifyRequest): Extract<Principal, { kind: 'user' }> {
  const p = requirePrincipal(req);
  if (p.kind !== 'user') throw forbidden('This endpoint requires a user session');
  return p;
}

export function requireSuperAdmin(req: FastifyRequest): Extract<Principal, { kind: 'user' }> {
  const p = requireUser(req);
  if (!p.isSuperAdmin) throw forbidden('Super administrator only');
  return p;
}

/**
 * The caller's role in an organization and the projects they are limited to (null = all; ADR 0030).
 * API keys, super administrators, owners and admins are never limited.
 */
async function membershipOf(req: FastifyRequest, s: Services, organizationId: string): Promise<{ role: OrgRole; projects: Set<string> | null } | null> {
  const p = requirePrincipal(req);
  if (p.kind === 'apiKey') return p.organizationId === organizationId ? { role: p.role, projects: null } : null;
  if (p.isSuperAdmin) {
    const exists = await s.prisma.organization.count({ where: { id: organizationId } });
    return exists ? { role: 'ORGANIZATION_OWNER', projects: null } : null;
  }
  const m = await s.prisma.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId: p.userId } },
    select: { role: true, allProjects: true, projects: { select: { projectId: true } } },
  });
  if (!m) return null;
  const limited = !m.allProjects && m.role !== 'ORGANIZATION_OWNER' && m.role !== 'ADMIN';
  return { role: m.role, projects: limited ? new Set(m.projects.map((x) => x.projectId)) : null };
}

/**
 * Tenant gate. Returns the caller's effective role in the organization.
 * Non-members get 404 (existence is not leaked); members lacking the permission get 403.
 */
export async function orgAccess(req: FastifyRequest, s: Services, organizationId: string, perm: Permission): Promise<OrgRole> {
  return (await orgScope(req, s, organizationId, perm)).role;
}

/**
 * Like `orgAccess`, plus the projects the caller may see (null = all). Organization-level lists of project data
 * filter with it; `inScope` checks one project.
 */
export async function orgScope(req: FastifyRequest, s: Services, organizationId: string, perm: Permission) {
  const m = await membershipOf(req, s, organizationId);
  if (!m) throw notFound('Organization');
  if (!roleHas(m.role, perm)) throw forbidden();
  const projects = m.projects;
  return {
    role: m.role,
    projects,
    inScope: (projectId: string) => projects === null || projects.has(projectId),
    /** Prisma `where` fragment restricting a project-bound model to the scope. */
    where: (): { projectId?: { in: string[] } } => (projects === null ? {} : { projectId: { in: [...projects] } }),
  };
}

export async function projectAccess(req: FastifyRequest, s: Services, projectId: string, perm: Permission) {
  requirePrincipal(req);
  const project = await s.prisma.project.findUnique({ where: { id: projectId } });
  if (!project) throw notFound('Project');
  try {
    const scope = await orgScope(req, s, project.organizationId, perm);
    // Outside the member's projects: indistinguishable from a project that does not exist.
    if (!scope.inScope(project.id)) throw notFound('Project');
    return { project, role: scope.role };
  } catch (err) {
    if (err instanceof AppError && err.code === 'NOT_FOUND') throw notFound('Project');
    throw err;
  }
}
