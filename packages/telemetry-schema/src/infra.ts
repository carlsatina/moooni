import Type, { type Static } from 'typebox';

/** Data of METRIC and HEARTBEAT events sent by the infrastructure agent (agents/infrastructure-go). */
const N = Type.Number({ minimum: 0 });
const Pct = Type.Number({ minimum: 0, maximum: 100_000 }); // container CPU can exceed 100 % (several cores)
const Str = (max = 256) => Type.String({ maxLength: max });

export const HostMetricDataSchema = Type.Object({
  kind: Type.Literal('host'),
  cpu: Type.Optional(
    Type.Object({ usage_pct: Pct, user_pct: Pct, system_pct: Pct, iowait_pct: Pct, steal_pct: Pct, cores: Type.Integer({ minimum: 0, maximum: 4096 }) }),
  ),
  load: Type.Optional(Type.Object({ l1: N, l5: N, l15: N })),
  mem: Type.Optional(Type.Object({ total: N, used: N, available: N, used_pct: Pct, swap_total: N, swap_used: N })),
  disks: Type.Array(
    Type.Object({ mount: Str(512), device: Str(512), fstype: Str(64), total: N, used: N, used_pct: Pct, inodes_used_pct: Pct }),
    { maxItems: 64 },
  ),
  disk_io: Type.Array(Type.Object({ device: Str(), read_bps: N, write_bps: N, read_iops: N, write_iops: N }), { maxItems: 64 }),
  net: Type.Array(Type.Object({ iface: Str(), rx_bps: N, tx_bps: N, rx_errors: N, tx_errors: N }), { maxItems: 64 }),
  temps: Type.Optional(Type.Array(Type.Object({ sensor: Str(), celsius: Type.Number() }), { maxItems: 64 })),
  processes: N,
  uptime_sec: N,
});
export type HostMetricData = Static<typeof HostMetricDataSchema>;

export const ContainerSampleSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  name: Str(),
  image: Str(512),
  state: Str(32),
  health: Type.Optional(Str(32)),
  restarts: N,
  started_at: Type.Optional(Str(64)),
  /** Last run's outcome, sent for exited and dead containers (agent ≥ 0.1.2). */
  exit_code: Type.Optional(Type.Integer({ minimum: -2147483648, maximum: 2147483647 })),
  oom_killed: Type.Optional(Type.Boolean()),
  finished_at: Type.Optional(Str(64)),
  compose_project: Type.Optional(Str()),
  compose_service: Type.Optional(Str()),
  cpu_pct: Pct,
  mem_used: N,
  mem_limit: N,
  mem_pct: Pct,
  net_rx_bps: N,
  net_tx_bps: N,
  blk_read_bps: N,
  blk_write_bps: N,
});
export type ContainerSample = Static<typeof ContainerSampleSchema>;

export const ContainerMetricDataSchema = Type.Object({
  kind: Type.Literal('containers'),
  docker_version: Str(64),
  containers: Type.Array(ContainerSampleSchema, { maxItems: 500 }),
});
export type ContainerMetricData = Static<typeof ContainerMetricDataSchema>;

/**
 * Runtime metrics of one application process (Node SDK), ADR 0017. Sent with a SERVER_INGEST key; `host_id` is the
 * machine and `service` the application. Not part of the server registry.
 */
export const ProcessMetricDataSchema = Type.Object({
  kind: Type.Literal('process'),
  runtime: Str(32),
  runtime_version: Str(64),
  pid: Type.Integer({ minimum: 0, maximum: 2 ** 31 }),
  uptime_sec: N,
  /** Share of one core used by the process over the interval (can exceed 100 with worker threads). */
  cpu_pct: Pct,
  rss: N,
  heap_used: N,
  heap_total: N,
  external: Type.Optional(N),
  event_loop: Type.Optional(Type.Object({ p50_ms: N, p99_ms: N, max_ms: N, utilization: Type.Number({ minimum: 0, maximum: 1 }) })),
  gc: Type.Optional(Type.Object({ count: N, pause_ms: N })),
  active_handles: Type.Optional(N),
});
export type ProcessMetricData = Static<typeof ProcessMetricDataSchema>;

export const MetricDataSchema = Type.Union([HostMetricDataSchema, ContainerMetricDataSchema, ProcessMetricDataSchema]);
export type MetricData = Static<typeof MetricDataSchema>;

export const HeartbeatDataSchema = Type.Object({
  agent_version: Str(64),
  interval_sec: Type.Integer({ minimum: 1, maximum: 86_400 }),
  heartbeat_sec: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  inventory: Type.Object({
    hostname: Str(),
    os: Str(64),
    platform: Str(128),
    platform_version: Str(128),
    kernel: Str(128),
    arch: Str(64),
    cpu_model: Str(),
    cores: Type.Integer({ minimum: 0, maximum: 4096 }),
    mem_total: N,
    boot_time: N,
    virtualization: Type.Optional(Str(64)),
  }),
  docker: Type.Optional(Type.Object({ enabled: Type.Boolean(), available: Type.Boolean() })),
  buffer: Type.Optional(Type.Object({ batches: N, bytes: N, dropped: N })),
});
export type HeartbeatData = Static<typeof HeartbeatDataSchema>;
