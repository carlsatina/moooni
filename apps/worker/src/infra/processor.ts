import type { PrismaClient } from '@moooni/database';
import type { ContainerMetricData, HeartbeatData, NormalizedEvent } from '@moooni/telemetry-schema';
import type { MetricStore } from '@moooni/telemetry-storage';

const iso = (s: string | undefined) => {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) || t < Date.UTC(2000, 0, 1) ? null : new Date(t); // Docker reports 0001-01-01 for never-started
};

// Raw queries take timestamps as epoch milliseconds (to_timestamp), independent of how the driver serializes dates.

/**
 * METRIC and HEARTBEAT sink: stores samples (MetricStore) and keeps the server / container registry current.
 * Registry writes are idempotent upserts, so retries and duplicated events are harmless; out-of-order events never
 * move lastSeenAt backwards (GREATEST).
 */
export class InfraProcessor {
  readonly #prisma: PrismaClient;
  readonly #store: MetricStore;
  constructor(prisma: PrismaClient, store: MetricStore) {
    this.#prisma = prisma;
    this.#store = store;
  }

  async metrics(events: NormalizedEvent[]): Promise<number> {
    const stored = await this.#store.insert(events);
    // Application process samples (Node SDK) and OpenTelemetry metrics describe a program, not a machine: they never
    // register a server.
    const machine = events.filter((e) => !['process', 'otel'].includes((e.data as { kind?: string }).kind ?? ''));
    if (machine.length) await this.#touchServers(machine);
    const containers = events.filter((e) => (e.data as { kind?: string }).kind === 'containers');
    if (containers.length) await this.#upsertContainers(containers);
    return stored;
  }

  async heartbeats(events: NormalizedEvent[]): Promise<number> {
    // Latest heartbeat per host wins.
    const latest = new Map<string, NormalizedEvent>();
    for (const e of events) {
      const k = `${e.projectId}/${e.hostId}`;
      const cur = latest.get(k);
      if (!cur || cur.ts < e.ts) latest.set(k, e);
    }
    for (const e of latest.values()) {
      const d = e.data as unknown as HeartbeatData;
      const inv = d.inventory;
      const at = new Date(e.ts);
      const fields = {
        hostname: inv.hostname || e.hostId!,
        environment: e.environment,
        os: inv.os || null,
        platform: inv.platform || null,
        platformVersion: inv.platform_version || null,
        kernel: inv.kernel || null,
        arch: inv.arch || null,
        cpuModel: inv.cpu_model || null,
        cores: inv.cores || null,
        memTotal: inv.mem_total ? BigInt(Math.round(inv.mem_total)) : null,
        bootTime: inv.boot_time ? new Date(inv.boot_time * 1000) : null,
        virtualization: inv.virtualization || null,
        agentVersion: d.agent_version,
        intervalSec: d.interval_sec,
        heartbeatSec: d.heartbeat_sec ?? null,
        dockerEnabled: d.docker?.enabled ?? false,
        dockerAvailable: d.docker?.available ?? false,
        buffer: d.buffer ?? undefined,
      };
      const existing = await this.#prisma.server.findUnique({
        where: { projectId_hostId: { projectId: e.projectId, hostId: e.hostId! } },
        select: { lastHeartbeatAt: true, lastSeenAt: true, firstSeenAt: true },
      });
      if (!existing) {
        await this.#prisma.server.upsert({
          where: { projectId_hostId: { projectId: e.projectId, hostId: e.hostId! } },
          create: { organizationId: e.organizationId, projectId: e.projectId, hostId: e.hostId!, ...fields, firstSeenAt: at, lastSeenAt: at, lastHeartbeatAt: at },
          update: {},
        });
        continue;
      }
      // A replayed (older) heartbeat must not overwrite newer inventory; it can only extend firstSeenAt backwards.
      if (existing.lastHeartbeatAt && existing.lastHeartbeatAt >= at) {
        if (existing.firstSeenAt > at)
          await this.#prisma.server.update({ where: { projectId_hostId: { projectId: e.projectId, hostId: e.hostId! } }, data: { firstSeenAt: at } });
        continue;
      }
      await this.#prisma.server.update({
        where: { projectId_hostId: { projectId: e.projectId, hostId: e.hostId! } },
        data: { ...fields, lastHeartbeatAt: at, lastSeenAt: existing.lastSeenAt > at ? existing.lastSeenAt : at, firstSeenAt: existing.firstSeenAt < at ? existing.firstSeenAt : at },
      });
    }
    return events.length;
  }

  async #touchServers(events: NormalizedEvent[]): Promise<void> {
    // Earliest and latest sample per host in the batch (backfill can span hours).
    const span = new Map<string, { e: NormalizedEvent; first: number; last: number }>();
    for (const e of events) {
      const k = `${e.projectId}/${e.hostId}`;
      const cur = span.get(k);
      if (!cur) span.set(k, { e, first: e.ts, last: e.ts });
      else {
        cur.first = Math.min(cur.first, e.ts);
        cur.last = Math.max(cur.last, e.ts);
      }
    }
    const rows = [...span.values()];
    await this.#prisma.$executeRawUnsafe(
      `INSERT INTO servers (id, organization_id, project_id, host_id, hostname, environment, first_seen_at, last_seen_at)
       SELECT gen_random_uuid(), o, p, h, h, env, to_timestamp(f / 1000.0), to_timestamp(l / 1000.0)
       FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::float8[], $6::float8[]) AS u(o, p, h, env, f, l)
       ON CONFLICT (project_id, host_id) DO UPDATE SET last_seen_at = GREATEST(servers.last_seen_at, excluded.last_seen_at),
         first_seen_at = LEAST(servers.first_seen_at, excluded.first_seen_at)`,
      rows.map((r) => r.e.organizationId),
      rows.map((r) => r.e.projectId),
      rows.map((r) => r.e.hostId),
      rows.map((r) => r.e.environment),
      rows.map((r) => r.first),
      rows.map((r) => r.last),
    );
  }

  async #upsertContainers(events: NormalizedEvent[]): Promise<void> {
    // Latest sample per container across the batch.
    const latest = new Map<string, { e: NormalizedEvent; c: ContainerMetricData['containers'][number]; first: number }>();
    for (const e of events)
      for (const c of (e.data as unknown as ContainerMetricData).containers) {
        const k = `${e.projectId}/${e.hostId}/${c.id}`;
        const cur = latest.get(k);
        if (!cur) latest.set(k, { e, c, first: e.ts });
        else {
          cur.first = Math.min(cur.first, e.ts);
          if (cur.e.ts < e.ts) Object.assign(cur, { e, c });
        }
      }
    const rows = [...latest.values()];
    const col = <T>(f: (r: (typeof rows)[number]) => T) => rows.map(f);
    await this.#prisma.$executeRawUnsafe(
      `INSERT INTO containers (id, organization_id, project_id, host_id, container_id, name, image, compose_project, compose_service,
         state, health, restarts, started_at, first_seen_at, last_seen_at, exit_code, oom_killed, finished_at)
       SELECT gen_random_uuid(), o, p, h, cid, n, img, cp, cs, st, hl, rs, to_timestamp(sa / 1000.0), to_timestamp(f / 1000.0), to_timestamp(t / 1000.0),
              ec, oom, to_timestamp(fa / 1000.0)
       FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[],
                   $11::int[], $12::float8[], $13::float8[], $14::float8[], $15::int[], $16::bool[], $17::float8[])
            AS u(o, p, h, cid, n, img, cp, cs, st, hl, rs, sa, f, t, ec, oom, fa)
       ON CONFLICT (project_id, host_id, container_id) DO UPDATE SET
         name = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.name ELSE containers.name END,
         image = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.image ELSE containers.image END,
         state = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.state ELSE containers.state END,
         health = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.health ELSE containers.health END,
         restarts = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.restarts ELSE containers.restarts END,
         started_at = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.started_at ELSE containers.started_at END,
         exit_code = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.exit_code ELSE containers.exit_code END,
         oom_killed = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.oom_killed ELSE containers.oom_killed END,
         finished_at = CASE WHEN excluded.last_seen_at >= containers.last_seen_at THEN excluded.finished_at ELSE containers.finished_at END,
         first_seen_at = LEAST(containers.first_seen_at, excluded.first_seen_at),
         last_seen_at = GREATEST(containers.last_seen_at, excluded.last_seen_at)`,
      col((r) => r.e.organizationId),
      col((r) => r.e.projectId),
      col((r) => r.e.hostId),
      col((r) => r.c.id),
      col((r) => r.c.name),
      col((r) => r.c.image),
      col((r) => r.c.compose_project || null),
      col((r) => r.c.compose_service || null),
      col((r) => r.c.state),
      col((r) => r.c.health || null),
      col((r) => Math.round(r.c.restarts)),
      col((r) => iso(r.c.started_at)?.getTime() ?? null),
      col((r) => r.first),
      col((r) => r.e.ts),
      col((r) => r.c.exit_code ?? null),
      col((r) => r.c.oom_killed ?? false),
      col((r) => iso(r.c.finished_at)?.getTime() ?? null),
    );
  }
}
