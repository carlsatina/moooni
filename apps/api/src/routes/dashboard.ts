import { Type, type Static } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { AppError, notFound, roleHas } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { orgScope, requireUser } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

/** Card catalog (ADR 0038). Organization cards ignore `projectId`; project cards default to the first visible project. */
export const ORG_CARD_TYPES = ['org-summary', 'projects', 'log-severity'] as const;
export const PROJECT_CARD_TYPES = ['issues', 'error-trend', 'uptime', 'visitors', 'top-pages', 'web-vitals', 'slow-transactions', 'servers'] as const;
export const MAX_CARDS = 24;
export const MAX_DASHBOARDS = 10;

const Card = Type.Object(
  {
    id: Type.String({ pattern: '^[A-Za-z0-9_-]{1,40}$' }),
    type: Type.Enum([...ORG_CARD_TYPES, ...PROJECT_CARD_TYPES]),
    size: Type.Union([Type.Literal('sm'), Type.Literal('md'), Type.Literal('lg')]),
    projectId: Type.Optional(Nullable(Uuid)),
    period: Type.Optional(Type.Union([Type.Literal('24h'), Type.Literal('7d'), Type.Literal('30d')])),
    title: Type.Optional(Type.String({ maxLength: 60 })),
  },
  { additionalProperties: false },
);
export type DashboardCard = Static<typeof Card>;
const Cards = Type.Array(Card, { maxItems: MAX_CARDS });
const Name = Type.String({ minLength: 1, maxLength: 60 });

export const BUILTIN_CARDS: DashboardCard[] = [
  { id: 'summary', type: 'org-summary', size: 'lg' },
  { id: 'issues', type: 'issues', size: 'md', period: '24h' },
  { id: 'uptime', type: 'uptime', size: 'sm' },
  { id: 'errors', type: 'error-trend', size: 'md', period: '24h' },
  { id: 'servers', type: 'servers', size: 'sm' },
  { id: 'visitors', type: 'visitors', size: 'md', period: '7d' },
  { id: 'severity', type: 'log-severity', size: 'sm' },
];

const Dashboard = Type.Object({ id: Uuid, name: Type.String(), cards: Type.Array(Card), createdAt: DateTime, updatedAt: DateTime });
const DefaultDashboard = Type.Object({
  cards: Type.Array(Card),
  source: Type.Union([Type.Literal('organization'), Type.Literal('builtin')]),
  updatedAt: Nullable(DateTime),
  canEdit: Type.Boolean({ description: 'Whether the caller may change the organization default' }),
});

type Row = { id: string; name: string; cards: unknown; createdAt: Date; updatedAt: Date };
const present = (r: Row) => ({ id: r.id, name: r.name, cards: r.cards as DashboardCard[], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString() });

/**
 * Checks a card list (ADR 0038 §4, ADR 0039 §3) and returns it as stored: unique ids, project cards only for projects
 * of the organization that `visible` accepts (missing and invisible answer alike), no project on organization cards.
 */
async function cleanCards(s: Services, organizationId: string, cards: DashboardCard[], visible: (projectId: string) => boolean) {
  if (new Set(cards.map((c) => c.id)).size !== cards.length) throw new AppError('VALIDATION_FAILED', 'Card ids must be unique');
  const isOrgCard = (t: string) => (ORG_CARD_TYPES as readonly string[]).includes(t);
  const clean = cards.map(({ projectId, ...c }): DashboardCard => (isOrgCard(c.type) || !projectId ? c : { ...c, projectId }));
  const wanted = [...new Set(clean.flatMap((c) => (c.projectId ? [c.projectId] : [])))];
  if (wanted.length) {
    const found = await s.prisma.project.findMany({ where: { organizationId, id: { in: wanted } }, select: { id: true } });
    const ok = new Set(found.map((p) => p.id).filter(visible));
    const bad = wanted.find((id) => !ok.has(id));
    if (bad) throw new AppError('VALIDATION_FAILED', `Unknown project ${bad}`);
  }
  return clean;
}

/** Overview dashboards: the member's own (ADR 0039 §1) and the organization default (§2). */
export async function dashboardRoutes(app: App, s: Services): Promise<void> {
  const defaultOf = async (organizationId: string, canEdit: boolean): Promise<Static<typeof DefaultDashboard>> => {
    const row = await s.prisma.organizationDashboard.findUnique({ where: { organizationId } });
    return row
      ? { cards: row.cards as DashboardCard[], source: 'organization', updatedAt: row.updatedAt.toISOString(), canEdit }
      : { cards: BUILTIN_CARDS, source: 'builtin', updatedAt: null, canEdit };
  };
  const canEditDefault = async (req: FastifyRequest, organizationId: string) => {
    const { role } = await orgScope(req, s, organizationId, 'telemetry:read');
    return roleHas(role, 'org:update');
  };
  /** The caller's own dashboard; anyone else's answers 404. */
  const own = async (req: FastifyRequest, id: string) => {
    const { userId } = requireUser(req);
    const row = await s.prisma.dashboard.findUnique({ where: { id } });
    if (!row || row.userId !== userId) throw notFound('Dashboard');
    const scope = await orgScope(req, s, row.organizationId, 'telemetry:read').catch((err) => {
      throw err instanceof AppError && err.code === 'NOT_FOUND' ? notFound('Dashboard') : err;
    });
    return { row, scope, userId };
  };
  const nameTaken = async (organizationId: string, userId: string, name: string, except?: string) =>
    (await s.prisma.dashboard.count({ where: { organizationId, userId, name: { equals: name, mode: 'insensitive' }, ...(except ? { id: { not: except } } : {}) } })) > 0;

  app.get(
    '/organizations/:orgId/dashboards',
    {
      schema: {
        tags: ['dashboards'],
        description: 'Your dashboards in this organization, oldest first, and the organization default.',
        params: IdParams('orgId'),
        response: { 200: Type.Object({ data: Type.Array(Dashboard), default: DefaultDashboard }), ...errorResponses },
      },
    },
    async (req) => {
      const { userId } = requireUser(req);
      const organizationId = req.params.orgId;
      const canEdit = await canEditDefault(req, organizationId);
      const rows = await s.prisma.dashboard.findMany({ where: { organizationId, userId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      return { data: rows.map(present), default: await defaultOf(organizationId, canEdit) };
    },
  );

  app.post(
    '/organizations/:orgId/dashboards',
    {
      schema: {
        tags: ['dashboards'],
        description: 'Creates a dashboard; without `cards` it starts as a copy of the organization default.',
        params: IdParams('orgId'),
        body: Type.Object({ name: Name, cards: Type.Optional(Cards) }, { additionalProperties: false }),
        response: { 201: Type.Object({ data: Dashboard }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { userId } = requireUser(req);
      const organizationId = req.params.orgId;
      const scope = await orgScope(req, s, organizationId, 'telemetry:read');
      const name = req.body.name.trim();
      if (!name) throw new AppError('VALIDATION_FAILED', 'Name is required');
      const cards = req.body.cards
        ? await cleanCards(s, organizationId, req.body.cards, scope.inScope)
        : (await defaultOf(organizationId, false)).cards;
      // Serialized per member so two concurrent creates cannot pass the count or name check together.
      const row = await s.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`dashboards:${organizationId}:${userId}`}))`;
        if ((await tx.dashboard.count({ where: { organizationId, userId } })) >= MAX_DASHBOARDS)
          throw new AppError('CONFLICT', `At most ${MAX_DASHBOARDS} dashboards per organization`);
        if ((await tx.dashboard.count({ where: { organizationId, userId, name: { equals: name, mode: 'insensitive' } } })) > 0)
          throw new AppError('CONFLICT', 'You already have a dashboard with this name');
        return tx.dashboard.create({ data: { organizationId, userId, name, cards } });
      });
      return reply.code(201).send({ data: present(row) });
    },
  );

  app.patch(
    '/dashboards/:dashboardId',
    {
      schema: {
        tags: ['dashboards'],
        params: IdParams('dashboardId'),
        body: Type.Object({ name: Type.Optional(Name), cards: Type.Optional(Cards) }, { additionalProperties: false }),
        response: { 200: Type.Object({ data: Dashboard }), ...errorResponses },
      },
    },
    async (req) => {
      const { row, scope, userId } = await own(req, req.params.dashboardId);
      const data: { name?: string; cards?: DashboardCard[] } = {};
      if (req.body.name !== undefined) {
        const name = req.body.name.trim();
        if (!name) throw new AppError('VALIDATION_FAILED', 'Name is required');
        if (await nameTaken(row.organizationId, userId, name, row.id)) throw new AppError('CONFLICT', 'You already have a dashboard with this name');
        data.name = name;
      }
      if (req.body.cards) data.cards = await cleanCards(s, row.organizationId, req.body.cards, scope.inScope);
      const updated = await s.prisma.dashboard.update({ where: { id: row.id }, data });
      return { data: present(updated) };
    },
  );

  app.delete(
    '/dashboards/:dashboardId',
    { schema: { tags: ['dashboards'], params: IdParams('dashboardId'), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const { row } = await own(req, req.params.dashboardId);
      await s.prisma.dashboard.deleteMany({ where: { id: row.id } });
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/organizations/:orgId/default-dashboard',
    { schema: { tags: ['dashboards'], params: IdParams('orgId'), response: { 200: Type.Object({ data: DefaultDashboard }), ...errorResponses } } },
    async (req) => ({ data: await defaultOf(req.params.orgId, await canEditDefault(req, req.params.orgId)) }),
  );

  app.put(
    '/organizations/:orgId/default-dashboard',
    {
      schema: {
        tags: ['dashboards'],
        description: 'Sets what members see on the Default tab (needs org:update). Project cards may name any project of the organization.',
        params: IdParams('orgId'),
        body: Type.Object({ cards: Cards }, { additionalProperties: false }),
        response: { 200: Type.Object({ data: DefaultDashboard }), ...errorResponses },
      },
    },
    async (req) => {
      const { userId } = requireUser(req);
      const organizationId = req.params.orgId;
      await orgScope(req, s, organizationId, 'org:update');
      const cards = await cleanCards(s, organizationId, req.body.cards, () => true);
      await s.prisma.$transaction(async (tx) => {
        await tx.organizationDashboard.upsert({
          where: { organizationId },
          create: { organizationId, cards, updatedById: userId },
          update: { cards, updatedById: userId },
        });
        await audit(tx, req, { organizationId, action: 'dashboard.default_updated', targetType: 'organization', targetId: organizationId, metadata: { cards: cards.length } });
      });
      return { data: await defaultOf(organizationId, true) };
    },
  );

  app.delete(
    '/organizations/:orgId/default-dashboard',
    {
      schema: { tags: ['dashboards'], description: 'Back to the built-in default (needs org:update).', params: IdParams('orgId'), response: { 200: Type.Object({ data: DefaultDashboard }), ...errorResponses } },
    },
    async (req) => {
      const organizationId = req.params.orgId;
      await orgScope(req, s, organizationId, 'org:update');
      await s.prisma.$transaction(async (tx) => {
        const { count } = await tx.organizationDashboard.deleteMany({ where: { organizationId } });
        if (count) await audit(tx, req, { organizationId, action: 'dashboard.default_reset', targetType: 'organization', targetId: organizationId });
      });
      return { data: await defaultOf(organizationId, true) };
    },
  );
}
