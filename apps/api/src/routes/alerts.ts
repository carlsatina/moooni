import { Type, type Static } from '@fastify/type-provider-typebox';
import { AppError, SecretBox, notFound } from '@moooni/shared';
import type { AlertRule, Incident, NotificationChannel, Prisma } from '@moooni/database';
import { CHANNEL_TYPES, ChannelConfigError, DeliveryError, NotificationSender, describeChannel, parseChannelConfig, type ChannelConfig, type ChannelType } from '@moooni/notifications';
import { SsrfGuard } from '@moooni/uptime';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { orgAccess, orgScope, projectAccess, requireUser } from '../plugins/auth.ts';
import type { BrandingService } from '../services/branding.ts';
import { audit } from '../services/audit.ts';
import { perCallerLimit } from '../services/rate-limits.ts';
import { correlate } from '../services/correlation.ts';

const RULE_KINDS = ['uptime_down', 'server_offline', 'host_metric', 'container_down', 'error_new_issue', 'error_spike', 'log_match'] as const;
const Severity = Type.Enum(['critical', 'warning', 'info']);
const Ids = Type.Array(Type.String({ maxLength: 128 }), { maxItems: 500 });
const RuleConfig = Type.Object(
  {
    group: Type.Optional(Type.Enum(['rule', 'project'])),
    monitorIds: Type.Optional(Type.Array(Uuid, { maxItems: 500 })),
    hostIds: Type.Optional(Ids),
    minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1440 })),
    metric: Type.Optional(Type.Enum(['cpu', 'memory', 'disk', 'load1', 'swap'])),
    op: Type.Optional(Type.Enum(['>', '<'])),
    threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1e9 })),
    names: Type.Optional(Ids),
    unhealthy: Type.Optional(Type.Boolean()),
    includeRegressions: Type.Optional(Type.Boolean()),
    search: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    services: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 20 })),
    minSeverity: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 })),
  },
  { additionalProperties: false },
);
const RuleBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  kind: Type.Enum([...RULE_KINDS]),
  config: Type.Optional(RuleConfig),
  severity: Type.Optional(Severity),
  enabled: Type.Optional(Type.Boolean()),
  channelIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
  renotifyMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_080 })),
  escalateAfterMinutes: Type.Optional(Nullable(Type.Integer({ minimum: 1, maximum: 10_080 }))),
  escalationChannelIds: Type.Optional(Type.Array(Uuid, { maxItems: 20 })),
});
const AlertSchema = Type.Object({ id: Uuid, ruleId: Uuid, key: Type.String(), status: Type.String(), label: Type.String(), message: Nullable(Type.String()), value: Nullable(Type.Number()), firedAt: Nullable(DateTime), resolvedAt: Nullable(DateTime), incidentId: Nullable(Uuid) });
const RuleSchema = Type.Object({
  id: Uuid,
  projectId: Uuid,
  name: Type.String(),
  kind: Type.String(),
  config: Type.Record(Type.String(), Type.Unknown()),
  severity: Type.String(),
  enabled: Type.Boolean(),
  channelIds: Type.Array(Type.String()),
  renotifyMinutes: Type.Integer(),
  escalateAfterMinutes: Nullable(Type.Integer()),
  escalationChannelIds: Type.Array(Type.String()),
  firing: Type.Integer(),
  createdAt: DateTime,
});
const ChannelSchema = Type.Object({ id: Uuid, name: Type.String(), type: Type.String(), summary: Type.String(), enabled: Type.Boolean(), createdAt: DateTime, lastDelivery: Nullable(Type.Object({ status: Type.String(), at: DateTime, error: Nullable(Type.String()) })) });
const ChannelBody = Type.Object({ name: Type.String({ minLength: 1, maxLength: 120 }), type: Type.Enum([...CHANNEL_TYPES]), config: Type.Record(Type.String(), Type.Unknown()), enabled: Type.Optional(Type.Boolean()) });
const IncidentStatus = Type.Enum(['OPEN', 'ACKNOWLEDGED', 'INVESTIGATING', 'RESOLVED']);
const IncidentSchema = Type.Object({
  id: Uuid,
  projectId: Uuid,
  projectName: Type.String(),
  title: Type.String(),
  severity: Type.String(),
  status: Type.String(),
  openedAt: DateTime,
  lastAlertAt: DateTime,
  acknowledgedAt: Nullable(DateTime),
  resolvedAt: Nullable(DateTime),
  assignee: Nullable(Type.Object({ id: Uuid, name: Type.String() })),
  firing: Type.Integer(),
  alerts: Type.Integer(),
});
const SilenceSchema = Type.Object({ id: Uuid, projectId: Nullable(Uuid), ruleId: Nullable(Uuid), matcher: Type.String(), reason: Nullable(Type.String()), startsAt: DateTime, endsAt: DateTime, active: Type.Boolean() });

const iso = (d: Date | null) => d?.toISOString() ?? null;
const presentAlert = (a: { id: string; ruleId: string; dedupKey: string; status: string; label: string; message: string | null; value: number | null; firedAt: Date | null; resolvedAt: Date | null; incidentId: string | null }) => ({
  id: a.id,
  ruleId: a.ruleId,
  key: a.dedupKey,
  status: a.status,
  label: a.label,
  message: a.message,
  value: a.value,
  firedAt: iso(a.firedAt),
  resolvedAt: iso(a.resolvedAt),
  incidentId: a.incidentId,
});

/** Alert rules, notification channels, incidents, silences and in-app notifications (ADR 0015). */
export async function alertRoutes(app: App, s: Services, brand: BrandingService): Promise<void> {
  const channelTestLimit = perCallerLimit(s.limiter, 'channel-test', 10); // test messages per minute per user or key
  const box = s.config.encryptionKey ? new SecretBox(s.config.encryptionKey) : null;
  const sender = new NotificationSender({ guard: new SsrfGuard({ allowCidrs: s.config.uptime.allowCidrs }), smtpUrl: s.config.smtp.url, smtpFrom: s.config.smtp.from });

  // ---- rules -------------------------------------------------------------------------------------------------
  async function checkChannels(organizationId: string, ids: string[] | undefined) {
    if (!ids?.length) return;
    const n = await s.prisma.notificationChannel.count({ where: { id: { in: ids }, organizationId } });
    if (n !== new Set(ids).size) throw new AppError('VALIDATION_FAILED', 'Unknown notification channel');
  }
  async function presentRules(rules: AlertRule[]) {
    const firing = await s.prisma.alertState.groupBy({ by: ['ruleId'], where: { ruleId: { in: rules.map((r) => r.id) }, status: 'firing' }, _count: true });
    const n = new Map(firing.map((f) => [f.ruleId, f._count]));
    return rules.map((r) => ({
      id: r.id,
      projectId: r.projectId,
      name: r.name,
      kind: r.kind,
      config: r.config as Record<string, unknown>,
      severity: r.severity,
      enabled: r.enabled,
      channelIds: r.channelIds,
      renotifyMinutes: r.renotifyMinutes,
      escalateAfterMinutes: r.escalateAfterMinutes,
      escalationChannelIds: r.escalationChannelIds,
      firing: n.get(r.id) ?? 0,
      createdAt: r.createdAt.toISOString(),
    }));
  }
  const loadRule = async (req: Parameters<typeof projectAccess>[0], projectId: string, ruleId: string, perm: 'telemetry:read' | 'alert:manage') => {
    const { project } = await projectAccess(req, s, projectId, perm);
    const rule = await s.prisma.alertRule.findUnique({ where: { id: ruleId } });
    if (!rule || rule.projectId !== project.id) throw notFound('Alert rule');
    return { project, rule };
  };
  const validateRule = (kind: string, c: Static<typeof RuleConfig>) => {
    if (kind === 'host_metric' && (c.threshold === undefined || !c.metric)) throw new AppError('VALIDATION_FAILED', 'host_metric needs config.metric and config.threshold');
    if ((kind === 'error_spike' || kind === 'log_match') && c.minutes !== undefined && c.minutes > 60) throw new AppError('VALIDATION_FAILED', 'config.minutes is at most 60 for this rule');
  };

  app.get(
    '/projects/:projectId/alert-rules',
    { schema: { tags: ['alerts'], params: IdParams('projectId'), response: { 200: Type.Object({ data: Type.Array(RuleSchema) }), ...errorResponses } } },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      return { data: await presentRules(await s.prisma.alertRule.findMany({ where: { projectId: project.id }, orderBy: { name: 'asc' } })) };
    },
  );
  app.post(
    '/projects/:projectId/alert-rules',
    { schema: { tags: ['alerts'], params: IdParams('projectId'), body: RuleBody, response: { 201: Type.Object({ data: RuleSchema }), ...errorResponses } } },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'alert:manage');
      const b = req.body;
      validateRule(b.kind, b.config ?? {});
      await checkChannels(project.organizationId, [...(b.channelIds ?? []), ...(b.escalationChannelIds ?? [])]);
      const rule = await s.prisma.alertRule.create({
        data: {
          organizationId: project.organizationId,
          projectId: project.id,
          name: b.name,
          kind: b.kind,
          config: (b.config ?? {}) as Prisma.InputJsonValue,
          severity: b.severity ?? 'critical',
          enabled: b.enabled ?? true,
          channelIds: b.channelIds ?? [],
          renotifyMinutes: b.renotifyMinutes ?? 0,
          escalateAfterMinutes: b.escalateAfterMinutes ?? null,
          escalationChannelIds: b.escalationChannelIds ?? [],
        },
      });
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'alert_rule.created', targetType: 'alert_rule', targetId: rule.id, metadata: { name: rule.name, kind: rule.kind } });
      return reply.code(201).send({ data: (await presentRules([rule]))[0]! });
    },
  );
  app.get(
    '/projects/:projectId/alert-rules/:ruleId',
    {
      schema: {
        tags: ['alerts'],
        params: Type.Object({ projectId: Uuid, ruleId: Uuid }),
        response: { 200: Type.Object({ data: Type.Intersect([RuleSchema, Type.Object({ alerts: Type.Array(AlertSchema) })]) }), ...errorResponses },
      },
    },
    async (req) => {
      const { rule } = await loadRule(req, req.params.projectId, req.params.ruleId, 'telemetry:read');
      const alerts = await s.prisma.alertState.findMany({ where: { ruleId: rule.id }, orderBy: [{ status: 'asc' }, { firedAt: 'desc' }], take: 500 });
      return { data: { ...(await presentRules([rule]))[0]!, alerts: alerts.map(presentAlert) } };
    },
  );
  app.patch(
    '/projects/:projectId/alert-rules/:ruleId',
    { schema: { tags: ['alerts'], params: Type.Object({ projectId: Uuid, ruleId: Uuid }), body: Type.Partial(RuleBody), response: { 200: Type.Object({ data: RuleSchema }), ...errorResponses } } },
    async (req) => {
      const { project, rule } = await loadRule(req, req.params.projectId, req.params.ruleId, 'alert:manage');
      const b = req.body;
      if (b.kind && b.kind !== rule.kind) throw new AppError('VALIDATION_FAILED', 'The kind of a rule cannot change; create a new rule');
      validateRule(rule.kind, b.config ?? (rule.config as Static<typeof RuleConfig>));
      await checkChannels(project.organizationId, [...(b.channelIds ?? []), ...(b.escalationChannelIds ?? [])]);
      const { kind: _k, config, ...rest } = b;
      const updated = await s.prisma.alertRule.update({ where: { id: rule.id }, data: { ...rest, ...(config ? { config: config as Prisma.InputJsonValue } : {}) } });
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'alert_rule.updated', targetType: 'alert_rule', targetId: rule.id, metadata: { fields: Object.keys(b) } });
      return { data: (await presentRules([updated]))[0]! };
    },
  );
  app.delete(
    '/projects/:projectId/alert-rules/:ruleId',
    { schema: { tags: ['alerts'], params: Type.Object({ projectId: Uuid, ruleId: Uuid }), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const { project, rule } = await loadRule(req, req.params.projectId, req.params.ruleId, 'alert:manage');
      await s.prisma.alertRule.delete({ where: { id: rule.id } });
      await audit(s.prisma, req, { organizationId: project.organizationId, action: 'alert_rule.deleted', targetType: 'alert_rule', targetId: rule.id, metadata: { name: rule.name } });
      return reply.code(204).send(null);
    },
  );

  // ---- channels ----------------------------------------------------------------------------------------------
  const requireBox = () => {
    if (!box) throw new AppError('VALIDATION_FAILED', 'Notification channels need MOOONI_ENCRYPTION_KEY to be set');
    return box;
  };
  const parse = (type: string, raw: Record<string, unknown>): ChannelConfig => {
    try {
      return parseChannelConfig(type as ChannelType, raw);
    } catch (err) {
      if (err instanceof ChannelConfigError) throw new AppError('VALIDATION_FAILED', err.message);
      throw err;
    }
  };
  async function presentChannels(rows: NotificationChannel[]) {
    const last = await s.prisma.notificationDelivery.findMany({
      where: { channelId: { in: rows.map((r) => r.id) }, status: { in: ['sent', 'failed'] } },
      orderBy: { createdAt: 'desc' },
      distinct: ['channelId'],
      select: { channelId: true, status: true, sentAt: true, createdAt: true, lastError: true },
    });
    const byId = new Map(last.map((l) => [l.channelId, l]));
    return rows.map((r) => {
      let summary: string;
      try {
        summary = box ? describeChannel(JSON.parse(box.decrypt(r.configEnc)) as ChannelConfig) : '';
      } catch {
        summary = '(cannot be decrypted)';
      }
      const l = byId.get(r.id);
      return {
        id: r.id,
        name: r.name,
        type: r.type,
        summary,
        enabled: r.enabled,
        createdAt: r.createdAt.toISOString(),
        lastDelivery: l ? { status: l.status, at: (l.sentAt ?? l.createdAt).toISOString(), error: l.lastError } : null,
      };
    });
  }
  const loadChannel = async (req: Parameters<typeof orgAccess>[0], orgId: string, id: string, perm: 'org:read' | 'alert:manage') => {
    await orgAccess(req, s, orgId, perm);
    const c = await s.prisma.notificationChannel.findUnique({ where: { id } });
    if (!c || c.organizationId !== orgId) throw notFound('Channel');
    return c;
  };

  app.get(
    '/organizations/:orgId/channels',
    { schema: { tags: ['alerts'], params: IdParams('orgId'), response: { 200: Type.Object({ data: Type.Array(ChannelSchema) }), ...errorResponses } } },
    async (req) => {
      await orgAccess(req, s, req.params.orgId, 'org:read');
      return { data: await presentChannels(await s.prisma.notificationChannel.findMany({ where: { organizationId: req.params.orgId }, orderBy: { name: 'asc' } })) };
    },
  );
  app.post(
    '/organizations/:orgId/channels',
    { schema: { tags: ['alerts'], params: IdParams('orgId'), body: ChannelBody, response: { 201: Type.Object({ data: ChannelSchema }), ...errorResponses } } },
    async (req, reply) => {
      await orgAccess(req, s, req.params.orgId, 'alert:manage');
      const config = parse(req.body.type, req.body.config);
      const c = await s.prisma.notificationChannel.create({
        data: { organizationId: req.params.orgId, name: req.body.name, type: req.body.type, configEnc: requireBox().encrypt(JSON.stringify(config)), enabled: req.body.enabled ?? true },
      });
      await audit(s.prisma, req, { organizationId: req.params.orgId, action: 'channel.created', targetType: 'channel', targetId: c.id, metadata: { name: c.name, type: c.type } });
      return reply.code(201).send({ data: (await presentChannels([c]))[0]! });
    },
  );
  app.patch(
    '/organizations/:orgId/channels/:channelId',
    {
      schema: {
        tags: ['alerts'],
        params: Type.Object({ orgId: Uuid, channelId: Uuid }),
        body: Type.Object({ name: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })), config: Type.Optional(Type.Record(Type.String(), Type.Unknown())), enabled: Type.Optional(Type.Boolean()) }),
        response: { 200: Type.Object({ data: ChannelSchema }), ...errorResponses },
      },
    },
    async (req) => {
      const c = await loadChannel(req, req.params.orgId, req.params.channelId, 'alert:manage');
      const data: Prisma.NotificationChannelUpdateInput = {};
      if (req.body.name !== undefined) data.name = req.body.name;
      if (req.body.enabled !== undefined) data.enabled = req.body.enabled;
      if (req.body.config) data.configEnc = requireBox().encrypt(JSON.stringify(parse(c.type, req.body.config)));
      const updated = await s.prisma.notificationChannel.update({ where: { id: c.id }, data });
      await audit(s.prisma, req, { organizationId: c.organizationId, action: 'channel.updated', targetType: 'channel', targetId: c.id, metadata: { fields: Object.keys(req.body) } });
      return { data: (await presentChannels([updated]))[0]! };
    },
  );
  app.delete(
    '/organizations/:orgId/channels/:channelId',
    { schema: { tags: ['alerts'], params: Type.Object({ orgId: Uuid, channelId: Uuid }), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const c = await loadChannel(req, req.params.orgId, req.params.channelId, 'alert:manage');
      await s.prisma.notificationChannel.delete({ where: { id: c.id } });
      await audit(s.prisma, req, { organizationId: c.organizationId, action: 'channel.deleted', targetType: 'channel', targetId: c.id, metadata: { name: c.name } });
      return reply.code(204).send(null);
    },
  );
  app.post(
    '/organizations/:orgId/channels/:channelId/test',
    {
      schema: { tags: ['alerts'], params: Type.Object({ orgId: Uuid, channelId: Uuid }), response: { 200: Type.Object({ data: Type.Object({ ok: Type.Boolean(), error: Nullable(Type.String()) }) }), ...errorResponses } },
    },
    async (req) => {
      const c = await loadChannel(req, req.params.orgId, req.params.channelId, 'alert:manage');
      await channelTestLimit(req); // each test sends a real message
      const config = JSON.parse(requireBox().decrypt(c.configEnc)) as ChannelConfig;
      const org = await s.prisma.organization.findUnique({ where: { id: c.organizationId }, select: { name: true } });
      try {
        await sender.send(config, { kind: 'test', title: `Test notification for "${c.name}"`, severity: 'info', project: org?.name ?? '', alerts: [{ label: 'This channel works', message: null }], totalAlerts: 1, brand: (await brand.get()).branding.productName });
        return { data: { ok: true, error: null } };
      } catch (err) {
        return { data: { ok: false, error: err instanceof DeliveryError ? err.message : 'sending failed' } };
      }
    },
  );

  // ---- incidents ---------------------------------------------------------------------------------------------
  async function presentIncidents(rows: Incident[]) {
    const ids = rows.map((r) => r.id);
    const [counts, projects, users] = await Promise.all([
      s.prisma.alertState.groupBy({ by: ['incidentId', 'status'], where: { incidentId: { in: ids } }, _count: true }),
      s.prisma.project.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.projectId))] } }, select: { id: true, name: true } }),
      s.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.assigneeId).filter((x): x is string => !!x) } }, select: { id: true, name: true } }),
    ]);
    const pn = new Map(projects.map((p) => [p.id, p.name]));
    const un = new Map(users.map((u) => [u.id, u]));
    const cnt = (id: string, firingOnly: boolean) => counts.filter((c) => c.incidentId === id && (!firingOnly || c.status === 'firing')).reduce((a, c) => a + c._count, 0);
    return rows.map((r) => ({
      id: r.id,
      projectId: r.projectId,
      projectName: pn.get(r.projectId) ?? '',
      title: r.title,
      severity: r.severity,
      status: r.status,
      openedAt: r.openedAt.toISOString(),
      lastAlertAt: r.lastAlertAt.toISOString(),
      acknowledgedAt: iso(r.acknowledgedAt),
      resolvedAt: iso(r.resolvedAt),
      assignee: r.assigneeId ? (un.get(r.assigneeId) ?? null) : null,
      firing: cnt(r.id, true),
      alerts: cnt(r.id, false),
    }));
  }
  const loadIncident = async (req: Parameters<typeof orgAccess>[0], orgId: string, id: string, perm: 'telemetry:read' | 'incident:manage') => {
    const scope = await orgScope(req, s, orgId, perm);
    const inc = await s.prisma.incident.findUnique({ where: { id } });
    if (!inc || inc.organizationId !== orgId || !scope.inScope(inc.projectId)) throw notFound('Incident');
    return inc;
  };

  app.get(
    '/organizations/:orgId/incidents',
    {
      schema: {
        tags: ['alerts'],
        params: IdParams('orgId'),
        querystring: Type.Object({ status: Type.Optional(Type.Enum(['active', 'resolved', 'all'])), projectId: Type.Optional(Uuid), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) }),
        response: { 200: Type.Object({ data: Type.Array(IncidentSchema) }), ...errorResponses },
      },
    },
    async (req) => {
      const scope = await orgScope(req, s, req.params.orgId, 'telemetry:read');
      if (req.query.projectId && !scope.inScope(req.query.projectId)) throw notFound('Project');
      const st = req.query.status ?? 'active';
      const rows = await s.prisma.incident.findMany({
        where: {
          organizationId: req.params.orgId,
          ...scope.where(),
          ...(req.query.projectId ? { projectId: req.query.projectId } : {}),
          ...(st === 'active' ? { status: { not: 'RESOLVED' } } : st === 'resolved' ? { status: 'RESOLVED' } : {}),
        },
        orderBy: { openedAt: 'desc' },
        take: req.query.limit ?? 100,
      });
      return { data: await presentIncidents(rows) };
    },
  );
  app.get(
    '/organizations/:orgId/incidents/:incidentId',
    {
      schema: {
        tags: ['alerts'],
        params: Type.Object({ orgId: Uuid, incidentId: Uuid }),
        response: {
          200: Type.Object({
            data: Type.Intersect([
              IncidentSchema,
              Type.Object({
                alertList: Type.Array(AlertSchema),
                events: Type.Array(Type.Object({ id: Uuid, ts: DateTime, type: Type.String(), user: Nullable(Type.Object({ id: Uuid, name: Type.String() })), data: Type.Record(Type.String(), Type.Unknown()) })),
                deliveries: Type.Array(Type.Object({ channel: Type.String(), kind: Type.String(), status: Type.String(), attempts: Type.Integer(), error: Nullable(Type.String()), at: DateTime })),
              }),
            ]),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const inc = await loadIncident(req, req.params.orgId, req.params.incidentId, 'telemetry:read');
      const [alerts, events, deliveries] = await Promise.all([
        s.prisma.alertState.findMany({ where: { incidentId: inc.id }, orderBy: [{ status: 'asc' }, { firedAt: 'asc' }], take: 1000 }),
        s.prisma.incidentEvent.findMany({ where: { incidentId: inc.id }, orderBy: { ts: 'asc' }, take: 2000 }),
        s.prisma.notificationDelivery.findMany({ where: { incidentId: inc.id }, orderBy: { createdAt: 'asc' }, take: 500, include: { channel: { select: { name: true } } } }),
      ]);
      const users = await s.prisma.user.findMany({ where: { id: { in: events.map((e) => e.userId).filter((x): x is string => !!x) } }, select: { id: true, name: true } });
      const un = new Map(users.map((u) => [u.id, u]));
      return {
        data: {
          ...(await presentIncidents([inc]))[0]!,
          alertList: alerts.map(presentAlert),
          events: events.map((e) => ({ id: e.id, ts: e.ts.toISOString(), type: e.type, user: e.userId ? (un.get(e.userId) ?? null) : null, data: e.data as Record<string, unknown> })),
          deliveries: deliveries.map((d) => ({ channel: d.channel.name, kind: d.kind, status: d.status, attempts: d.attempts, error: d.lastError, at: (d.sentAt ?? d.createdAt).toISOString() })),
        },
      };
    },
  );
  const N = Nullable;
  const CorrelationSchema = Type.Object({
    window: Type.Object({ from: DateTime, to: DateTime, baselineFrom: DateTime }),
    scope: Type.Object({ hostIds: Type.Array(Type.String()), monitorIds: Type.Array(Type.String()), issueIds: Type.Array(Type.String()) }),
    items: Type.Array(
      Type.Object({
        ts: DateTime,
        kind: Type.Union([Type.Literal('incident'), Type.Literal('uptime'), Type.Literal('error'), Type.Literal('log'), Type.Literal('performance'), Type.Literal('infrastructure')]),
        title: Type.String(),
        detail: N(Type.String()),
        reason: Type.String(),
        inScope: Type.Boolean(),
        ref: N(Type.Object({ type: Type.Union([Type.Literal('monitor'), Type.Literal('issue'), Type.Literal('host'), Type.Literal('trace'), Type.Literal('log'), Type.Literal('transaction')]), id: Type.String() })),
      }),
    ),
    signals: Type.Object({
      logs: Type.Object({
        errors: Type.Integer(),
        baselineErrors: Type.Integer(),
        bucketSeconds: Type.Integer(),
        series: Type.Array(Type.Object({ ts: DateTime, count: Type.Integer() })),
        samples: Type.Array(Type.Object({ eventId: Type.String(), ts: DateTime, service: N(Type.String()), hostId: N(Type.String()), message: Type.String(), traceId: N(Type.String()) })),
      }),
      errors: Type.Object({
        newIssues: Type.Integer(),
        activeIssues: Type.Array(Type.Object({ id: Uuid, title: Type.String(), level: Type.String(), firstSeen: DateTime, lastSeen: DateTime, isNew: Type.Boolean() })),
      }),
      performance: Type.Object({ count: Type.Number(), p95: N(Type.Number()), baselineP95: N(Type.Number()), errorRate: Type.Number(), baselineErrorRate: Type.Number() }),
      uptime: Type.Array(Type.Object({ monitorId: Uuid, name: Type.String(), from: DateTime, to: N(DateTime), durationSec: Type.Number(), error: N(Type.String()) })),
      infrastructure: Type.Array(Type.Object({ hostId: Type.String(), hostname: Type.String(), cpuMax: N(Type.Number()), memMax: N(Type.Number()), diskMax: N(Type.Number()) })),
    }),
  });
  app.get(
    '/organizations/:orgId/incidents/:incidentId/correlation',
    {
      schema: {
        tags: ['alerts'],
        summary: 'Signals around an incident (correlated, not causal)',
        params: Type.Object({ orgId: Uuid, incidentId: Uuid }),
        querystring: Type.Object({
          beforeMin: Type.Optional(Type.Integer({ minimum: 0, maximum: 240, default: 30 })),
          afterMin: Type.Optional(Type.Integer({ minimum: 0, maximum: 240, default: 15 })),
        }),
        response: { 200: Type.Object({ data: CorrelationSchema }), ...errorResponses },
      },
    },
    async (req) => {
      const inc = await loadIncident(req, req.params.orgId, req.params.incidentId, 'telemetry:read');
      return { data: await correlate(s, inc, req.query) };
    },
  );
  app.post(
    '/organizations/:orgId/incidents/:incidentId/status',
    { schema: { tags: ['alerts'], params: Type.Object({ orgId: Uuid, incidentId: Uuid }), body: Type.Object({ status: IncidentStatus }), response: { 200: Type.Object({ data: IncidentSchema }), ...errorResponses } } },
    async (req) => {
      const user = requireUser(req);
      const inc = await loadIncident(req, req.params.orgId, req.params.incidentId, 'incident:manage');
      const status = req.body.status;
      if (inc.status === 'RESOLVED' && status !== 'RESOLVED') throw new AppError('CONFLICT', 'A resolved incident cannot be reopened; a new alert opens a new incident');
      const now = new Date();
      const updated = await s.prisma.$transaction(async (tx) => {
        const data: Prisma.IncidentUpdateInput = { status };
        if (status !== 'OPEN' && !inc.acknowledgedAt) Object.assign(data, { acknowledgedAt: now, acknowledgedById: user.userId });
        if (status === 'RESOLVED') {
          Object.assign(data, { resolvedAt: now, resolvedById: user.userId, pendingUpdate: false });
          // Firing alerts are closed with the incident; if their condition still holds they fire again (new incident).
          await tx.alertState.updateMany({ where: { incidentId: inc.id, status: 'firing' }, data: { status: 'ok', resolvedAt: now } });
        }
        await tx.incidentEvent.create({ data: { incidentId: inc.id, ts: now, type: status === 'RESOLVED' ? 'resolved' : 'status', userId: user.userId, data: { from: inc.status, to: status } } });
        return tx.incident.update({ where: { id: inc.id }, data });
      });
      await audit(s.prisma, req, { organizationId: inc.organizationId, action: 'incident.status', targetType: 'incident', targetId: inc.id, metadata: { from: inc.status, to: status } });
      return { data: (await presentIncidents([updated]))[0]! };
    },
  );
  app.post(
    '/organizations/:orgId/incidents/:incidentId/assign',
    { schema: { tags: ['alerts'], params: Type.Object({ orgId: Uuid, incidentId: Uuid }), body: Type.Object({ userId: Nullable(Uuid) }), response: { 200: Type.Object({ data: IncidentSchema }), ...errorResponses } } },
    async (req) => {
      const user = requireUser(req);
      const inc = await loadIncident(req, req.params.orgId, req.params.incidentId, 'incident:manage');
      if (req.body.userId) {
        const m = await s.prisma.membership.findUnique({ where: { organizationId_userId: { organizationId: inc.organizationId, userId: req.body.userId } } });
        if (!m) throw new AppError('VALIDATION_FAILED', 'The assignee must be a member of the organization');
      }
      const updated = await s.prisma.incident.update({ where: { id: inc.id }, data: { assigneeId: req.body.userId } });
      await s.prisma.incidentEvent.create({ data: { incidentId: inc.id, type: 'assigned', userId: user.userId, data: { assigneeId: req.body.userId } } });
      return { data: (await presentIncidents([updated]))[0]! };
    },
  );
  app.post(
    '/organizations/:orgId/incidents/:incidentId/comments',
    { schema: { tags: ['alerts'], params: Type.Object({ orgId: Uuid, incidentId: Uuid }), body: Type.Object({ text: Type.String({ minLength: 1, maxLength: 5000 }) }), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const user = requireUser(req);
      const inc = await loadIncident(req, req.params.orgId, req.params.incidentId, 'incident:manage');
      await s.prisma.incidentEvent.create({ data: { incidentId: inc.id, type: 'comment', userId: user.userId, data: { text: req.body.text } } });
      return reply.code(204).send(null);
    },
  );

  // ---- silences ----------------------------------------------------------------------------------------------
  const presentSilence = (x: { id: string; projectId: string | null; ruleId: string | null; matcher: string; reason: string | null; startsAt: Date; endsAt: Date }) => ({
    id: x.id,
    projectId: x.projectId,
    ruleId: x.ruleId,
    matcher: x.matcher,
    reason: x.reason,
    startsAt: x.startsAt.toISOString(),
    endsAt: x.endsAt.toISOString(),
    active: x.startsAt.getTime() <= Date.now() && x.endsAt.getTime() > Date.now(),
  });
  app.get(
    '/organizations/:orgId/silences',
    { schema: { tags: ['alerts'], params: IdParams('orgId'), response: { 200: Type.Object({ data: Type.Array(SilenceSchema) }), ...errorResponses } } },
    async (req) => {
      const scope = await orgScope(req, s, req.params.orgId, 'telemetry:read');
      const rows = await s.prisma.silence.findMany({ where: { organizationId: req.params.orgId, ...(scope.projects ? { projectId: { in: [...scope.projects] } } : {}), endsAt: { gt: new Date(Date.now() - 7 * 86_400_000) } }, orderBy: { endsAt: 'desc' } });
      return { data: rows.map(presentSilence) };
    },
  );
  app.post(
    '/organizations/:orgId/silences',
    {
      schema: {
        tags: ['alerts'],
        params: IdParams('orgId'),
        body: Type.Object({
          projectId: Type.Optional(Uuid),
          ruleId: Type.Optional(Uuid),
          matcher: Type.Optional(Type.String({ maxLength: 256 })),
          reason: Type.Optional(Type.String({ maxLength: 500 })),
          startsAt: Type.Optional(DateTime),
          endsAt: DateTime,
        }),
        response: { 201: Type.Object({ data: SilenceSchema }), ...errorResponses },
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const scope = await orgScope(req, s, req.params.orgId, 'incident:manage');
      const b = req.body;
      // A member limited to some projects silences within them only, never organization-wide.
      if (scope.projects && !(b.projectId && scope.inScope(b.projectId))) throw new AppError('VALIDATION_FAILED', 'Choose one of your projects for the silence');
      const startsAt = b.startsAt ? new Date(b.startsAt) : new Date();
      const endsAt = new Date(b.endsAt);
      if (endsAt <= startsAt) throw new AppError('VALIDATION_FAILED', '`endsAt` must be after `startsAt`');
      if (b.projectId && !(await s.prisma.project.count({ where: { id: b.projectId, organizationId: req.params.orgId } }))) throw new AppError('VALIDATION_FAILED', 'Unknown project');
      if (b.ruleId && !(await s.prisma.alertRule.count({ where: { id: b.ruleId, organizationId: req.params.orgId } }))) throw new AppError('VALIDATION_FAILED', 'Unknown rule');
      const x = await s.prisma.silence.create({
        data: { organizationId: req.params.orgId, projectId: b.projectId ?? null, ruleId: b.ruleId ?? null, matcher: b.matcher ?? '', reason: b.reason ?? null, startsAt, endsAt, createdById: user.userId },
      });
      await audit(s.prisma, req, { organizationId: req.params.orgId, action: 'silence.created', targetType: 'silence', targetId: x.id, metadata: { endsAt: b.endsAt } });
      return reply.code(201).send({ data: presentSilence(x) });
    },
  );
  app.delete(
    '/organizations/:orgId/silences/:silenceId',
    { schema: { tags: ['alerts'], params: Type.Object({ orgId: Uuid, silenceId: Uuid }), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const scope = await orgScope(req, s, req.params.orgId, 'incident:manage');
      const x = await s.prisma.silence.findUnique({ where: { id: req.params.silenceId } });
      if (x && scope.projects && !(x.projectId && scope.inScope(x.projectId))) throw notFound('Silence');
      if (!x || x.organizationId !== req.params.orgId) throw notFound('Silence');
      await s.prisma.silence.delete({ where: { id: x.id } });
      await audit(s.prisma, req, { organizationId: req.params.orgId, action: 'silence.deleted', targetType: 'silence', targetId: x.id });
      return reply.code(204).send(null);
    },
  );

  // ---- in-app notifications ----------------------------------------------------------------------------------
  app.get(
    '/me/notifications',
    {
      schema: {
        tags: ['alerts'],
        querystring: Type.Object({ unread: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
        response: {
          200: Type.Object({
            unread: Type.Integer(),
            data: Type.Array(Type.Object({ id: Uuid, organizationId: Uuid, incidentId: Nullable(Uuid), title: Type.String(), body: Type.String(), severity: Type.String(), read: Type.Boolean(), createdAt: DateTime })),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const user = requireUser(req);
      const where = { userId: user.userId, ...(req.query.unread ? { readAt: null } : {}) };
      const [rows, unread] = await Promise.all([
        s.prisma.inAppNotification.findMany({ where, orderBy: { createdAt: 'desc' }, take: req.query.limit ?? 30 }),
        s.prisma.inAppNotification.count({ where: { userId: user.userId, readAt: null } }),
      ]);
      return {
        unread,
        data: rows.map((n) => ({ id: n.id, organizationId: n.organizationId, incidentId: n.incidentId, title: n.title, body: n.body, severity: n.severity, read: !!n.readAt, createdAt: n.createdAt.toISOString() })),
      };
    },
  );
  app.post(
    '/me/notifications/read',
    { schema: { tags: ['alerts'], body: Type.Object({ ids: Type.Optional(Type.Array(Uuid, { maxItems: 200 })) }), response: { 204: Type.Null(), ...errorResponses } } },
    async (req, reply) => {
      const user = requireUser(req);
      await s.prisma.inAppNotification.updateMany({ where: { userId: user.userId, readAt: null, ...(req.body.ids ? { id: { in: req.body.ids } } : {}) }, data: { readAt: new Date() } });
      return reply.code(204).send(null);
    },
  );
}
