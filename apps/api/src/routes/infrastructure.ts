import { Type, type Static } from '@fastify/type-provider-typebox';
import { AppError, notFound } from '@moooni/shared';
import type { Server } from '@moooni/database';
import type { HostLatest } from '@moooni/telemetry-storage';
import type { App, Services } from '../types.ts';
import { DateTime, IdParams, Nullable, Uuid, errorResponses } from '../schemas.ts';
import { projectAccess } from '../plugins/auth.ts';
import { audit } from '../services/audit.ts';

const DAY = 86_400_000;
const Num = Nullable(Type.Number());
const Str = Nullable(Type.String());

const Latest = Nullable(
  Type.Object({
    ts: DateTime,
    cpuPct: Num,
    memPct: Num,
    memUsed: Num,
    memTotal: Num,
    load1: Num,
    load5: Num,
    load15: Num,
    diskUsedPct: Num,
    netRxBps: Num,
    netTxBps: Num,
    cores: Num,
    processes: Num,
    uptimeSec: Num,
  }),
);

const ServerSummary = Type.Object({
  id: Uuid,
  hostId: Type.String(),
  hostname: Type.String(),
  environment: Str,
  status: Type.Enum(['online', 'offline']),
  os: Str,
  platform: Str,
  platformVersion: Str,
  kernel: Str,
  arch: Str,
  cpuModel: Str,
  cores: Num,
  memTotal: Num,
  bootTime: Nullable(DateTime),
  virtualization: Str,
  agentVersion: Str,
  intervalSec: Num,
  dockerEnabled: Type.Boolean(),
  dockerAvailable: Type.Boolean(),
  buffer: Nullable(Type.Object({ batches: Type.Number(), bytes: Type.Number(), dropped: Type.Number() })),
  firstSeenAt: DateTime,
  lastSeenAt: DateTime,
  lastHeartbeatAt: Nullable(DateTime),
  latest: Latest,
  containers: Type.Object({ running: Type.Integer(), total: Type.Integer() }),
});

const ContainerInfo = Type.Object({
  id: Uuid,
  containerId: Type.String(),
  name: Type.String(),
  image: Type.String(),
  composeProject: Str,
  composeService: Str,
  state: Type.String(),
  health: Str,
  restarts: Type.Integer(),
  startedAt: Nullable(DateTime),
  /** Last run's outcome while exited or dead; null while running or when the agent does not report it (< 0.1.2). */
  exitCode: Nullable(Type.Integer()),
  oomKilled: Type.Boolean(),
  finishedAt: Nullable(DateTime),
  firstSeenAt: DateTime,
  lastSeenAt: DateTime,
  /** True when the agent reported the container in its last sample. */
  current: Type.Boolean(),
  latest: Nullable(
    Type.Object({
      ts: DateTime,
      cpuPct: Num,
      memUsed: Num,
      memLimit: Num,
      memPct: Num,
      netRxBps: Num,
      netTxBps: Num,
      blkReadBps: Num,
      blkWriteBps: Num,
    }),
  ),
});

const Range = Type.Object({ from: Type.Optional(DateTime), to: Type.Optional(DateTime) });
const Series = <T extends Parameters<typeof Type.Array>[0]>(point: T) =>
  Type.Object({ stepSeconds: Type.Integer(), source: Type.Enum(['raw', 'rollup', 'hybrid']), points: Type.Array(point) });
const HostPoint = Type.Object({
  ts: DateTime, cpu: Num, cpuMax: Num, memPct: Num, memPctMax: Num, load1: Num, diskUsedPct: Num,
  diskReadBps: Num, diskWriteBps: Num, netRxBps: Num, netTxBps: Num,
});
const ContainerPoint = Type.Object({
  ts: DateTime, cpu: Num, cpuMax: Num, memUsed: Num, memUsedMax: Num, memPct: Num,
  netRxBps: Num, netTxBps: Num, blkReadBps: Num, blkWriteBps: Num,
});

/** A server is offline when nothing (heartbeat or metric) arrived for 3 expected intervals (at least 3 minutes). */
export function serverStatus(server: Pick<Server, 'lastSeenAt' | 'heartbeatSec' | 'intervalSec'>, now = Date.now()): 'online' | 'offline' {
  const every = Math.max(server.heartbeatSec ?? 60, server.intervalSec ?? 30);
  return now - server.lastSeenAt.getTime() <= Math.max(3 * every * 1000, 180_000) ? 'online' : 'offline';
}

function range(q: Static<typeof Range>, defaultMs: number) {
  const to = q.to ? new Date(q.to) : new Date();
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - defaultMs);
  if (from >= to) throw new AppError('VALIDATION_FAILED', '`from` must be before `to`');
  if (to.getTime() - from.getTime() > 92 * DAY) throw new AppError('VALIDATION_FAILED', 'Time range is limited to 92 days');
  return { from, to };
}

function summary(r: Server, latest: HostLatest | undefined, containers: { running: number; total: number }) {
  const { hostId: _h, details: _d, ...l } = latest ?? ({} as HostLatest);
  return {
    id: r.id,
    hostId: r.hostId,
    hostname: r.hostname,
    environment: r.environment,
    status: serverStatus(r),
    os: r.os,
    platform: r.platform,
    platformVersion: r.platformVersion,
    kernel: r.kernel,
    arch: r.arch,
    cpuModel: r.cpuModel,
    cores: r.cores,
    memTotal: r.memTotal === null ? null : Number(r.memTotal),
    bootTime: r.bootTime?.toISOString() ?? null,
    virtualization: r.virtualization,
    agentVersion: r.agentVersion,
    intervalSec: r.intervalSec,
    dockerEnabled: r.dockerEnabled,
    dockerAvailable: r.dockerAvailable,
    buffer: (r.buffer as { batches: number; bytes: number; dropped: number } | null) ?? null,
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    lastHeartbeatAt: r.lastHeartbeatAt?.toISOString() ?? null,
    latest: latest ? l : null,
    containers,
  };
}

/** Infrastructure: servers registered by the agent, their containers, and metric series (ADR 0013). */
export async function infrastructureRoutes(app: App, s: Services): Promise<void> {
  const loadServer = async (req: Parameters<typeof projectAccess>[0], projectId: string, serverId: string) => {
    const { project } = await projectAccess(req, s, projectId, 'telemetry:read');
    const server = await s.prisma.server.findUnique({ where: { id: serverId } });
    if (!server || server.projectId !== project.id) throw notFound('Server');
    return { project, server, scope: { organizationId: project.organizationId, projectId: project.id } };
  };

  app.get(
    '/projects/:projectId/servers',
    {
      schema: {
        tags: ['infrastructure'],
        params: IdParams('projectId'),
        response: { 200: Type.Object({ data: Type.Array(ServerSummary) }), ...errorResponses },
      },
    },
    async (req) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'telemetry:read');
      const scope = { organizationId: project.organizationId, projectId: project.id };
      const servers = await s.prisma.server.findMany({ where: { projectId: project.id }, orderBy: { hostname: 'asc' }, take: 1000 });
      const [latest, counts] = await Promise.all([
        s.infraMetrics.latestHosts(scope),
        s.prisma.$queryRawUnsafe<{ host_id: string; running: number; total: number }[]>(
          `SELECT host_id, count(*) FILTER (WHERE state = 'running')::int running, count(*)::int total
           FROM containers WHERE project_id = $1::uuid AND last_seen_at > now() - interval '15 minutes' GROUP BY host_id`,
          project.id,
        ),
      ]);
      const byHost = new Map(counts.map((c) => [c.host_id, { running: c.running, total: c.total }]));
      return { data: servers.map((r) => summary(r, latest.get(r.hostId), byHost.get(r.hostId) ?? { running: 0, total: 0 })) };
    },
  );

  app.get(
    '/projects/:projectId/servers/:serverId',
    {
      schema: {
        tags: ['infrastructure'],
        params: Type.Object({ projectId: Uuid, serverId: Uuid }),
        response: {
          200: Type.Object({
            data: Type.Intersect([
              ServerSummary,
              Type.Object({
                disks: Type.Array(Type.Record(Type.String(), Type.Unknown())),
                diskIo: Type.Array(Type.Record(Type.String(), Type.Unknown())),
                network: Type.Array(Type.Record(Type.String(), Type.Unknown())),
                temps: Type.Array(Type.Record(Type.String(), Type.Unknown())),
                containerList: Type.Array(ContainerInfo),
              }),
            ]),
          }),
          ...errorResponses,
        },
      },
    },
    async (req) => {
      const { server, scope } = await loadServer(req, req.params.projectId, req.params.serverId);
      const [latestMap, samples, rows] = await Promise.all([
        s.infraMetrics.latestHosts(scope, [server.hostId]),
        s.infraMetrics.latestContainers(scope, server.hostId),
        // Containers seen in the last 24 h: current ones plus recently removed ones.
        s.prisma.container.findMany({
          where: { projectId: server.projectId, hostId: server.hostId, lastSeenAt: { gt: new Date(Date.now() - DAY) } },
          orderBy: [{ lastSeenAt: 'desc' }],
          take: 500,
        }),
      ]);
      const latest = latestMap.get(server.hostId);
      const sampleBy = new Map(samples.map((c) => [c.containerId, c]));
      const newest = rows.reduce((m, r) => Math.max(m, r.lastSeenAt.getTime()), 0);
      const containerList = rows
        .map((r) => {
          const smp = sampleBy.get(r.containerId);
          // In the agent's newest container sample, and that sample is recent (otherwise the host is offline/stale).
          const current = r.lastSeenAt.getTime() === newest && Date.now() - newest < 15 * 60_000;
          return {
            id: r.id,
            containerId: r.containerId,
            name: r.name,
            image: r.image,
            composeProject: r.composeProject,
            composeService: r.composeService,
            state: current ? r.state : 'removed',
            health: r.health,
            restarts: r.restarts,
            startedAt: r.startedAt?.toISOString() ?? null,
            exitCode: r.exitCode,
            oomKilled: r.oomKilled,
            finishedAt: r.finishedAt?.toISOString() ?? null,
            firstSeenAt: r.firstSeenAt.toISOString(),
            lastSeenAt: r.lastSeenAt.toISOString(),
            current,
            latest: smp && current
              ? { ts: smp.ts, cpuPct: smp.cpuPct, memUsed: smp.memUsed, memLimit: smp.memLimit, memPct: smp.memPct, netRxBps: smp.netRxBps,
                  netTxBps: smp.netTxBps, blkReadBps: smp.blkReadBps, blkWriteBps: smp.blkWriteBps }
              : null,
          };
        })
        .sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
      const d = (latest?.details ?? {}) as Record<string, Record<string, unknown>[] | undefined>;
      const counts = { running: containerList.filter((c) => c.current && c.state === 'running').length, total: containerList.filter((c) => c.current).length };
      return {
        data: { ...summary(server, latest, counts), disks: d.disks ?? [], diskIo: d.disk_io ?? [], network: d.net ?? [], temps: d.temps ?? [], containerList },
      };
    },
  );

  app.get(
    '/projects/:projectId/servers/:serverId/metrics',
    {
      schema: {
        tags: ['infrastructure'],
        params: Type.Object({ projectId: Uuid, serverId: Uuid }),
        querystring: Range,
        response: { 200: Type.Object({ data: Series(HostPoint) }), ...errorResponses },
      },
    },
    async (req) => {
      const { server, scope } = await loadServer(req, req.params.projectId, req.params.serverId);
      const { from, to } = range(req.query, DAY);
      return { data: await s.infraMetrics.hostSeries(scope, server.hostId, from, to) };
    },
  );

  app.get(
    '/projects/:projectId/servers/:serverId/containers/:containerId/metrics',
    {
      schema: {
        tags: ['infrastructure'],
        params: Type.Object({ projectId: Uuid, serverId: Uuid, containerId: Uuid }),
        querystring: Range,
        response: { 200: Type.Object({ data: Series(ContainerPoint) }), ...errorResponses },
      },
    },
    async (req) => {
      const { server, scope } = await loadServer(req, req.params.projectId, req.params.serverId);
      const c = await s.prisma.container.findUnique({ where: { id: req.params.containerId } });
      if (!c || c.projectId !== server.projectId || c.hostId !== server.hostId) throw notFound('Container');
      const { from, to } = range(req.query, DAY);
      return { data: await s.infraMetrics.containerSeries(scope, server.hostId, c.containerId, from, to) };
    },
  );

  app.delete(
    '/projects/:projectId/servers/:serverId',
    {
      schema: {
        tags: ['infrastructure'],
        params: Type.Object({ projectId: Uuid, serverId: Uuid }),
        response: { 204: Type.Null(), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { project } = await projectAccess(req, s, req.params.projectId, 'project:manage');
      const server = await s.prisma.server.findUnique({ where: { id: req.params.serverId } });
      if (!server || server.projectId !== project.id) throw notFound('Server');
      // Removes the server from the inventory; samples expire with retention. A running agent registers it again.
      await s.prisma.$transaction([
        s.prisma.container.deleteMany({ where: { projectId: project.id, hostId: server.hostId } }),
        s.prisma.server.delete({ where: { id: server.id } }),
      ]);
      await audit(s.prisma, req, {
        organizationId: project.organizationId,
        action: 'server.removed',
        targetType: 'project',
        targetId: project.id,
        metadata: { hostId: server.hostId, hostname: server.hostname },
      });
      return reply.code(204).send(null);
    },
  );
}
