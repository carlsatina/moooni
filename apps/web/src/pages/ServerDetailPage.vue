<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeft, ChevronDown, ChevronRight, Trash2 } from '@lucide/vue';
import { api, unwrap, type ContainerInfo } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatBytes, formatDateTime, formatPct, formatRate, formatUptime, timeAgo } from '@/lib/format';
import { hiddenCount, isProblem, listContainers, stateLabel } from '@/lib/containers';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import StatCard from '@/components/app/StatCard.vue';
import UsageBar from '@/components/app/UsageBar.vue';
import EChart from '@/components/app/EChart.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import { Button } from '@/components/ui/button';

const props = defineProps<{ projectId: string; serverId: string }>();
const auth = useAuth();
const router = useRouter();
const qc = useQueryClient();
const RANGES = [
  { value: '1h', label: '1 h', ms: 3_600_000 },
  { value: '6h', label: '6 h', ms: 6 * 3_600_000 },
  { value: '24h', label: '24 h', ms: 86_400_000 },
  { value: '7d', label: '7 d', ms: 7 * 86_400_000 },
  { value: '30d', label: '30 d', ms: 30 * 86_400_000 },
];
const range = ref('6h');
const rangeMs = computed(() => RANGES.find((r) => r.value === range.value)!.ms);
const path = computed(() => ({ projectId: props.projectId, serverId: props.serverId }));

const server = useQuery({
  queryKey: ['server', path],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/servers/{serverId}', { params: { path: path.value } })),
  refetchInterval: () => (document.hidden ? false : 30_000),
});
const series = useQuery({
  queryKey: ['server-metrics', path, range],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/servers/{serverId}/metrics', {
        params: { path: path.value, query: { from: new Date(Date.now() - rangeMs.value).toISOString() } },
      }),
    ),
  refetchInterval: () => (document.hidden ? false : 60_000),
});
const s = computed(() => server.data.value?.data);
const pts = computed(() => series.data.value?.data.points ?? []);

const line = (name: string, data: [string, number | null][], extra: Record<string, unknown> = {}) => ({
  name, type: 'line', showSymbol: false, connectNulls: false, data, ...extra,
});
const pctAxis = { type: 'value', min: 0, max: (v: { max: number }) => Math.max(100, Math.ceil(v.max)), axisLabel: { formatter: '{value}%' } };
const bytesAxis = { type: 'value', axisLabel: { formatter: (v: number) => formatBytes(v) } };
const tip = (fmt: (v: number) => string) => ({
  trigger: 'axis',
  valueFormatter: (v: number | null) => (v === null || v === undefined ? '—' : fmt(v)),
});
const charts = computed(() => {
  const p = pts.value;
  const t = (k: keyof (typeof p)[number]) => p.map((x) => [x.ts, x[k] as number | null] as [string, number | null]);
  return [
    { title: 'CPU', option: { yAxis: pctAxis, tooltip: tip((v) => `${v.toFixed(1)}%`), legend: { top: 0, right: 0 }, series: [line('avg', t('cpu'), { areaStyle: { opacity: 0.1 } }), line('max', t('cpuMax'), { lineStyle: { type: 'dotted' } })] } },
    { title: 'Memory', option: { yAxis: pctAxis, tooltip: tip((v) => `${v.toFixed(1)}%`), legend: { top: 0, right: 0 }, series: [line('avg', t('memPct'), { areaStyle: { opacity: 0.1 } }), line('max', t('memPctMax'), { lineStyle: { type: 'dotted' } })] } },
    { title: 'Load (1 min)', option: { tooltip: tip((v) => v.toFixed(2)), series: [line('load', t('load1'))] } },
    { title: 'Disk usage (fullest volume)', option: { yAxis: pctAxis, tooltip: tip((v) => `${v.toFixed(1)}%`), series: [line('used', t('diskUsedPct'))] } },
    { title: 'Disk I/O', option: { yAxis: bytesAxis, tooltip: tip((v) => formatRate(v)), legend: { top: 0, right: 0 }, series: [line('read', t('diskReadBps')), line('write', t('diskWriteBps'))] } },
    { title: 'Network', option: { yAxis: bytesAxis, tooltip: tip((v) => formatRate(v)), legend: { top: 0, right: 0 }, series: [line('in', t('netRxBps')), line('out', t('netTxBps'))] } },
  ];
});

// Containers: running ones (and problems) by default, heaviest first; the choice is remembered in this browser.
const SHOW_ALL_KEY = 'moooni.containers.showAll';
const showAll = ref(localStorage.getItem(SHOW_ALL_KEY) === '1');
watch(showAll, (v) => localStorage.setItem(SHOW_ALL_KEY, v ? '1' : '0'));
const containers = computed(() => listContainers(s.value?.containerList ?? [], showAll.value));
const hidden = computed(() => hiddenCount(s.value?.containerList ?? []));
// Expanding a row loads its series for the selected range.
const open = ref<string | null>(null);
const containerSeries = useQuery({
  queryKey: ['container-metrics', path, open, range],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/servers/{serverId}/containers/{containerId}/metrics', {
        params: { path: { ...path.value, containerId: open.value! }, query: { from: new Date(Date.now() - rangeMs.value).toISOString() } },
      }),
    ),
  enabled: () => !!open.value,
});
const containerCharts = computed(() => {
  const p = containerSeries.data.value?.data.points ?? [];
  const t = (k: keyof (typeof p)[number]) => p.map((x) => [x.ts, x[k] as number | null] as [string, number | null]);
  return [
    { title: 'CPU (100 % = one core)', option: { yAxis: { type: 'value', axisLabel: { formatter: '{value}%' } }, tooltip: tip((v) => `${v.toFixed(1)}%`), series: [line('avg', t('cpu'), { areaStyle: { opacity: 0.1 } }), line('max', t('cpuMax'), { lineStyle: { type: 'dotted' } })] } },
    { title: 'Memory', option: { yAxis: bytesAxis, tooltip: tip((v) => formatBytes(v)), series: [line('used', t('memUsed'), { areaStyle: { opacity: 0.1 } })] } },
    { title: 'Network', option: { yAxis: bytesAxis, tooltip: tip((v) => formatRate(v)), legend: { top: 0, right: 0 }, series: [line('in', t('netRxBps')), line('out', t('netTxBps'))] } },
  ];
});
const stateClass = (c: ContainerInfo) =>
  isProblem(c)
    ? 'bg-red-500/15 text-red-700 dark:text-red-300'
    : c.state === 'running'
      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
      : c.state === 'removed'
        ? 'bg-muted text-muted-foreground'
        : 'bg-amber-500/15 text-amber-700 dark:text-amber-300';

async function remove() {
  await unwrap(api.DELETE('/api/v1/projects/{projectId}/servers/{serverId}', { params: { path: path.value } }));
  await qc.invalidateQueries({ queryKey: ['servers'] });
  router.push({ path: '/infrastructure', query: { project: props.projectId } });
}
</script>

<template>
  <RouterLink :to="{ path: '/infrastructure', query: { project: projectId } }" class="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
    <ArrowLeft class="size-4" /> Infrastructure
  </RouterLink>
  <ErrorState v-if="server.error.value" :error="server.error.value" />
  <template v-else-if="s">
    <PageHeader :title="s.hostname" :description="[s.platform, s.platformVersion].filter(Boolean).join(' ') + (s.kernel ? ` · kernel ${s.kernel}` : '') + (s.arch ? ` · ${s.arch}` : '')">
      <template #actions>
        <span
          class="rounded-full px-2.5 py-1 text-xs font-medium"
          :class="s.status === 'online' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-red-500/15 text-red-700 dark:text-red-300'"
        >
          {{ s.status === 'online' ? 'Online' : `Offline · last seen ${timeAgo(s.lastSeenAt)}` }}
        </span>
        <ConfirmDialog
          v-if="auth.can('project:manage')"
          :title="`Remove ${s.hostname}?`"
          description="Removes the server and its containers from the inventory. Stored metrics expire with retention. If its agent keeps running, it registers again."
          confirm-label="Remove"
          :action="remove"
        >
          <Button variant="ghost" size="icon" aria-label="Remove server"><Trash2 class="size-4" /></Button>
        </ConfirmDialog>
      </template>
    </PageHeader>

    <div class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <StatCard label="CPU" :value="formatPct(s.latest?.cpuPct, 1)" :hint="s.cores ? `${s.cores} cores · ${s.cpuModel ?? ''}` : undefined" />
      <StatCard label="Memory" :value="formatPct(s.latest?.memPct, 1)" :hint="s.latest?.memUsed != null && s.memTotal ? `${formatBytes(s.latest.memUsed)} of ${formatBytes(s.memTotal)}` : undefined" />
      <StatCard label="Load" :value="s.latest?.load1?.toFixed(2)" :hint="s.latest ? `5 min ${s.latest.load5?.toFixed(2)} · 15 min ${s.latest.load15?.toFixed(2)}` : undefined" />
      <StatCard label="Uptime" :value="formatUptime(s.latest?.uptimeSec)" :hint="s.bootTime ? `booted ${formatDateTime(s.bootTime)}` : undefined" />
      <StatCard label="Processes" :value="s.latest?.processes" />
      <StatCard label="Containers" :value="s.dockerAvailable || s.containers.total ? `${s.containers.running} / ${s.containers.total}` : '—'" :hint="s.dockerAvailable ? 'running / present' : s.dockerEnabled ? 'Docker not reachable' : 'Docker module off'" />
    </div>

    <div class="mb-3 flex items-center justify-between gap-2">
      <h2 class="font-medium">Metrics</h2>
      <div class="flex rounded-lg border p-0.5" role="tablist" aria-label="Time range">
        <button
          v-for="r in RANGES"
          :key="r.value"
          role="tab"
          :aria-selected="range === r.value"
          class="rounded-md px-3 py-1 text-sm"
          :class="range === r.value ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground'"
          @click="range = r.value"
        >
          {{ r.label }}
        </button>
      </div>
    </div>
    <ErrorState v-if="series.error.value" :error="series.error.value" class="mb-3" />
    <div class="mb-6 grid gap-3 lg:grid-cols-2 2xl:grid-cols-3">
      <div v-for="c in charts" :key="c.title" class="rounded-xl border bg-card p-4">
        <div class="mb-1 text-sm font-medium">{{ c.title }}</div>
        <p v-if="!series.isPending.value && pts.length === 0" class="py-16 text-center text-sm text-muted-foreground">No samples in this range</p>
        <EChart v-else :option="c.option" height="180px" />
      </div>
    </div>

    <div class="mb-6 grid gap-3 lg:grid-cols-2">
      <div class="rounded-xl border bg-card p-4">
        <h2 class="mb-3 font-medium">Disks</h2>
        <p v-if="!s.disks.length" class="text-sm text-muted-foreground">No disk data.</p>
        <div v-for="d in s.disks" :key="String(d.mount)" class="mb-3 last:mb-0">
          <div class="mb-1 flex justify-between gap-2 text-sm">
            <span class="truncate font-mono">{{ d.mount }} <span class="text-xs text-muted-foreground">{{ d.device }} · {{ d.fstype }}</span></span>
            <span class="shrink-0 text-xs text-muted-foreground">{{ formatBytes(Number(d.used)) }} / {{ formatBytes(Number(d.total)) }}</span>
          </div>
          <UsageBar :value="Number(d.used_pct)" :label="`Disk ${d.mount}`" />
        </div>
      </div>
      <div class="rounded-xl border bg-card p-4">
        <h2 class="mb-3 font-medium">Network interfaces</h2>
        <p v-if="!s.network.length" class="text-sm text-muted-foreground">No interface data yet.</p>
        <table v-else class="w-full text-sm">
          <thead class="text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr><th class="pb-2 font-medium">Interface</th><th class="pb-2 text-right font-medium">In</th><th class="pb-2 text-right font-medium">Out</th><th class="pb-2 text-right font-medium">Errors</th></tr>
          </thead>
          <tbody>
            <tr v-for="n in s.network" :key="String(n.iface)" class="border-t">
              <td class="py-1.5 font-mono">{{ n.iface }}</td>
              <td class="py-1.5 text-right tabular-nums">{{ formatRate(Number(n.rx_bps)) }}</td>
              <td class="py-1.5 text-right tabular-nums">{{ formatRate(Number(n.tx_bps)) }}</td>
              <td class="py-1.5 text-right tabular-nums">{{ Number(n.rx_errors) + Number(n.tx_errors) }}</td>
            </tr>
          </tbody>
        </table>
        <template v-if="s.temps.length">
          <h3 class="mb-2 mt-4 text-sm font-medium">Temperatures</h3>
          <div class="flex flex-wrap gap-2">
            <span v-for="t in s.temps" :key="String(t.sensor)" class="rounded bg-muted px-2 py-0.5 text-xs">{{ t.sensor }} <strong class="tabular-nums">{{ Number(t.celsius).toFixed(0) }} °C</strong></span>
          </div>
        </template>
      </div>
    </div>

    <div class="mb-6 overflow-hidden rounded-xl border bg-card">
      <div class="flex items-center justify-between border-b px-4 py-3">
        <div>
          <h2 class="font-medium">Containers</h2>
          <p class="text-xs text-muted-foreground">
            {{ showAll ? 'Everything seen in the last 24 h' : 'Running and paused, heaviest first; problems always shown' }}
          </p>
        </div>
        <Button v-if="hidden" variant="outline" size="sm" :aria-pressed="showAll" @click="showAll = !showAll">
          {{ showAll ? 'Hide stopped' : `Show stopped (${hidden})` }}
        </Button>
      </div>
      <p v-if="!s.containerList.length" class="p-6 text-center text-sm text-muted-foreground">
        {{ s.dockerEnabled ? (s.dockerAvailable ? 'No containers.' : 'The agent cannot reach Docker (socket permissions or socket proxy).') : 'The Docker module is turned off for this agent.' }}
      </p>
      <p v-else-if="!containers.length" class="p-6 text-center text-sm text-muted-foreground">No running containers. {{ hidden }} stopped or removed in the last 24 h.</p>
      <template v-for="c in containers" :key="c.id">
        <button
          class="grid w-full grid-cols-[1.25rem_minmax(10rem,1.5fr)_7rem_minmax(6rem,1fr)_minmax(6rem,1fr)_8rem_5rem] items-center gap-3 border-b px-4 py-2.5 text-left text-sm last:border-b-0 hover:bg-accent/40 max-lg:grid-cols-[1.25rem_1fr_7rem]"
          :aria-expanded="open === c.id"
          :class="{ 'bg-red-500/5': isProblem(c) }"
          data-testid="container-row"
          @click="open = open === c.id ? null : c.id"
        >
          <component :is="open === c.id ? ChevronDown : ChevronRight" class="size-4 text-muted-foreground" />
          <span class="min-w-0">
            <span class="block truncate font-medium">{{ c.name }}</span>
            <span class="block truncate text-xs text-muted-foreground">{{ c.image }}<template v-if="c.composeProject"> · {{ c.composeProject }}/{{ c.composeService }}</template></span>
          </span>
          <span><span class="rounded px-1.5 py-0.5 text-xs capitalize" :class="stateClass(c)">{{ stateLabel(c) }}</span></span>
          <span class="max-lg:hidden"><UsageBar v-if="c.latest" :value="c.latest.cpuPct" :label="`CPU ${c.name}`" /></span>
          <span class="max-lg:hidden"><UsageBar v-if="c.latest" :value="c.latest.memPct" :label="`Memory ${c.name}`" /></span>
          <span class="text-xs tabular-nums text-muted-foreground max-lg:hidden">
            <template v-if="c.latest">{{ formatBytes(c.latest.memUsed ?? 0) }} · ↓{{ formatRate(c.latest.netRxBps) }}</template>
          </span>
          <span class="text-right text-xs text-muted-foreground max-lg:hidden" :title="`first seen ${formatDateTime(c.firstSeenAt)}`">
            {{ c.current ? (c.restarts ? `${c.restarts} restarts` : '') : timeAgo(c.lastSeenAt) }}
          </span>
        </button>
        <div v-if="open === c.id" class="border-b bg-muted/30 px-4 py-3">
          <div class="mb-2 flex flex-wrap gap-x-4 text-xs text-muted-foreground">
            <span class="font-mono">{{ c.containerId.slice(0, 12) }}</span>
            <span v-if="c.startedAt">started {{ formatDateTime(c.startedAt) }}</span>
            <span v-if="c.finishedAt && c.state !== 'running'">finished {{ formatDateTime(c.finishedAt) }}<template v-if="c.exitCode != null"> · exit code {{ c.exitCode }}</template></span>
            <span>first seen {{ formatDateTime(c.firstSeenAt) }}</span>
            <span>last seen {{ formatDateTime(c.lastSeenAt) }}</span>
            <span>{{ c.restarts }} restarts</span>
          </div>
          <ErrorState v-if="containerSeries.error.value" :error="containerSeries.error.value" />
          <div class="grid gap-3 lg:grid-cols-3">
            <div v-for="ch in containerCharts" :key="ch.title" class="rounded-lg border bg-card p-3">
              <div class="mb-1 text-xs font-medium">{{ ch.title }}</div>
              <EChart :option="ch.option" height="150px" />
            </div>
          </div>
        </div>
      </template>
    </div>

    <div class="rounded-xl border bg-card p-4 text-sm">
      <h2 class="mb-2 font-medium">Agent</h2>
      <dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-muted-foreground sm:grid-cols-[auto_1fr_auto_1fr]">
        <dt>Host id</dt><dd class="truncate font-mono text-foreground">{{ s.hostId }}</dd>
        <dt>Version</dt><dd class="text-foreground">{{ s.agentVersion ?? '—' }}</dd>
        <dt>Interval</dt><dd class="text-foreground">{{ s.intervalSec ? `${s.intervalSec} s` : '—' }}</dd>
        <dt>Last heartbeat</dt><dd class="text-foreground">{{ s.lastHeartbeatAt ? timeAgo(s.lastHeartbeatAt) : '—' }}</dd>
        <dt>Registered</dt><dd class="text-foreground">{{ formatDateTime(s.firstSeenAt) }}</dd>
        <dt>Disk buffer</dt>
        <dd class="text-foreground">
          <template v-if="s.buffer">{{ s.buffer.batches }} batches ({{ formatBytes(s.buffer.bytes) }})<span v-if="s.buffer.dropped" class="text-destructive"> · {{ s.buffer.dropped }} dropped</span></template>
          <template v-else>—</template>
        </dd>
        <template v-if="s.virtualization"><dt>Virtualization</dt><dd class="text-foreground">{{ s.virtualization }}</dd></template>
        <template v-if="s.environment"><dt>Environment</dt><dd class="text-foreground">{{ s.environment }}</dd></template>
      </dl>
    </div>
  </template>
  <p v-else class="p-8 text-center text-sm text-muted-foreground">Loading…</p>
</template>
