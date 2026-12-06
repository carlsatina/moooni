import { Type, type Static } from '@fastify/type-provider-typebox';
import { AppError } from '@moooni/shared';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { orgScope, requireUser } from '../plugins/auth.ts';

/** Card catalog (ADR 0038). Organization cards ignore `projectId`; project cards default to the first visible project. */
export const ORG_CARD_TYPES = ['org-summary', 'projects', 'log-severity'] as const;
export const PROJECT_CARD_TYPES = ['issues', 'error-trend', 'uptime', 'visitors', 'top-pages', 'web-vitals', 'slow-transactions', 'servers'] as const;
export const MAX_CARDS = 24;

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

export const DEFAULT_CARDS: DashboardCard[] = [
  { id: 'summary', type: 'org-summary', size: 'lg' },
  { id: 'issues', type: 'issues', size: 'md', period: '24h' },
  { id: 'uptime', type: 'uptime', size: 'sm' },
  { id: 'errors', type: 'error-trend', size: 'md', period: '24h' },
  { id: 'servers', type: 'servers', size: 'sm' },
  { id: 'visitors', type: 'visitors', size: 'md', period: '7d' },
  { id: 'severity', type: 'log-severity', size: 'sm' },
];

const Layout = Type.Object({ cards: Type.Array(Card), custom: Type.Boolean(), updatedAt: Nullable(DateTime) });

/** The signed-in member's overview layout in an organization (ADR 0038). */
export async function dashboardRoutes(app: App, s: Services): Promise<void> {
  const params = IdParams('orgId');

  app.get(
    '/organizations/:orgId/dashboard',
    { schema: { tags: ['organizations'], description: 'Your overview cards; the built-in default when you have not customized them.', params, response: { 200: Type.Object({ data: Layout }), ...errorResponses } } },
    async (req) => {
      const { userId } = requireUser(req);
      await orgScope(req, s, req.params.orgId, 'telemetry:read');
      const row = await s.prisma.dashboardLayout.findUnique({ where: { organizationId_userId: { organizationId: req.params.orgId, userId } } });
      return {
        data: row
          ? { cards: row.cards as DashboardCard[], custom: true, updatedAt: row.updatedAt.toISOString() }
          : { cards: DEFAULT_CARDS, custom: false, updatedAt: null },
      };
    },
  );

  app.put(
    '/organizations/:orgId/dashboard',
    {
      schema: {
        tags: ['organizations'],
        params,
        body: Type.Object({ cards: Type.Array(Card, { maxItems: MAX_CARDS }) }, { additionalProperties: false }),
        response: { 200: Type.Object({ data: Layout }), ...errorResponses },
      },
    },
    async (req) => {
      const { userId } = requireUser(req);
      const organizationId = req.params.orgId;
      const scope = await orgScope(req, s, organizationId, 'telemetry:read');
      const { cards } = req.body;
      if (new Set(cards.map((c) => c.id)).size !== cards.length) throw new AppError('VALIDATION_FAILED', 'Card ids must be unique');
      const isOrgCard = (t: string) => (ORG_CARD_TYPES as readonly string[]).includes(t);
      // Organization cards carry no project; drop it rather than store a meaningless reference.
      const clean = cards.map(({ projectId, ...c }) => (isOrgCard(c.type) || !projectId ? c : { ...c, projectId }));
      const wanted = [...new Set(clean.flatMap((c) => ('projectId' in c && c.projectId ? [c.projectId] : [])))];
      if (wanted.length) {
        const found = await s.prisma.project.findMany({ where: { organizationId, id: { in: wanted } }, select: { id: true } });
        const ok = new Set(found.map((p) => p.id).filter((id) => scope.inScope(id)));
        const bad = wanted.find((id) => !ok.has(id));
        if (bad) throw new AppError('VALIDATION_FAILED', `Unknown project ${bad}`);
      }
      const row = await s.prisma.dashboardLayout.upsert({
        where: { organizationId_userId: { organizationId, userId } },
        create: { organizationId, userId, cards: clean },
        update: { cards: clean },
      });
      return { data: { cards: clean, custom: true, updatedAt: row.updatedAt.toISOString() } };
    },
  );

  app.delete(
    '/organizations/:orgId/dashboard',
    { schema: { tags: ['organizations'], description: 'Back to the default cards.', params, response: { 200: Type.Object({ data: Layout }), ...errorResponses } } },
    async (req) => {
      const { userId } = requireUser(req);
      await orgScope(req, s, req.params.orgId, 'telemetry:read');
      await s.prisma.dashboardLayout.deleteMany({ where: { organizationId: req.params.orgId, userId } });
      return { data: { cards: DEFAULT_CARDS, custom: false, updatedAt: null } };
    },
  );
}
