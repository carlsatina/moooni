<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { Cpu } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { formatBytes, formatMs, timeAgo, formatUptime } from '@/lib/format';
import { PERF_RANGES, type PerfRange } from '@/composables/usePerfFilters';
import EChart from '@/components/app/EChart.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

/** Node.js process metrics per service (ADR 0017). */
const props = defineProps<{ projectId: string; range: PerfRange; environment: string }>();
const service = ref('');
const query = () => ({ from: new Date(Date.now() - PERF_RANGES[props.range]).toISOString(), ...(props.environment ? { environment: props.environment } : {}) });
const live = () => (document.hidden ? false : 60_000);

const overview = useQuery({
  queryKey: ['runtime', () => props.projectId, () => props.range, () => props.environment],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/runtime', { params: { path: { projectId: props.projectId }, query: query() } })),
  refetchInterval: live,
});
const services = computed(() => overview.data.value?.data.services ?? []);
watch(services, (list) => {
  if (!list.some((x) => x.service === service.value)) service.value = list[0]?.service ?? '';
});
const series = useQuery({
  queryKey: ['runtime-series', () => props.projectId, () => props.range, () => props.environment, service],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/runtime/series', { params: { path: { projectId: props.projectId }, query: { ...query(), service: service.value } } })),
  enabled: () => services.value.some((x) => x.service === service.value),
  refetchInterval: live,
});
const instances = computed(() => (overview.data.value?.data.instances ?? []).filter((i) => i.service === service.value));
const pts = computed(() => series.data.value?.data.points ?? []);
const half = computed(() => ((series.data.value?.data.stepSeconds ?? 60) * 1000) / 2);
const at = (ts: string) => Date.parse(ts) + half.value;
const xAxis = computed(() => (pts.value.length ? { type: 'time', min: Date.parse(pts.value[0]!.ts), max: Date.parse(pts.value.at(-1)!.ts) + 2 * half.value } : { type: 'time' }));
const line = (name: string, pick: (p: (typeof pts.value)[number]) => number | null, dashed = false) => ({
  name,
  type: 'line',
  showSymbol: pts.value.filter((p) => p.instances).length < 40,
  symbolSize: 4,
  ...(dashed ? { lineStyle: { type: 'dashed' } } : {}),
  data: pts.value.map((p) => [at(p.ts), pick(p)]),
});
const chart = (series: unknown[], unit: (v: number) => string) => ({
  xAxis: xAxis.value,
  legend: { top: 0, left: 0 },
  grid: { left: 8, right: 8, top: 32, bottom: 4, containLabel: true },
  tooltip: { trigger: 'axis', valueFormatter: (v: number | null) => (v === null || v === undefined ? '—' : unit(v)) },
  yAxis: { type: 'value', axisLabel: { formatter: (v: number) => unit(v) } },
  series,
});
const pct = (v: number) => `${Math.round(v)}%`;
const charts = computed(() => [
  { title: 'CPU (share of one core)', option: chart([line('avg', (p) => p.cpu), line('max', (p) => p.cpuMax, true)], pct) },
  { title: 'Memory', option: chart([line('RSS', (p) => p.rss), line('heap used', (p) => p.heapUsed), line('RSS max', (p) => p.rssMax, true)], (v) => formatBytes(v)) },
  { title: 'Event loop delay', option: chart([line('p99', (p) => p.eventLoopP99), line('max', (p) => p.eventLoopMax, true)], (v) => formatMs(v)) },
  {
    title: 'Event loop utilization · GC pause',
    option: {
      ...chart([line('utilization', (p) => (p.eventLoopUtilization === null ? null : p.eventLoopUtilization * 100))], pct),
      yAxis: [
        { type: 'value', max: 100, axisLabel: { formatter: (v: number) => `${v}%` } },
        { type: 'value', minInterval: 0.1, axisLabel: { formatter: (v: number) => `${v < 10 ? Number(v.toFixed(1)) : Math.round(v)} ms/min` }, splitLine: { show: false } },
      ],
      series: [
        line('utilization', (p) => (p.eventLoopUtilization === null ? null : Math.round(p.eventLoopUtilization * 1000) / 10)),
        { ...line('GC pause / min', (p) => (p.gcPauseMsPerMin === null ? null : Math.round(p.gcPauseMsPerMin * 10) / 10)), yAxisIndex: 1 },
      ],
    },
  },
]);
</script>

<template>
  <EmptyState
    v-if="overview.data.value && !services.length"
    :icon="Cpu"
    title="No runtime metrics in this range"
    description="The Node SDK sends process metrics (CPU, memory, event loop, GC) every 30 seconds by default — make sure processMetrics is not disabled."
  />
  <template v-else-if="services.length">
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <Select v-model="service">
        <SelectTrigger class="w-56" aria-label="Service"><SelectValue placeholder="Service" /></SelectTrigger>
        <SelectContent>
          <SelectItem v-for="x in services" :key="x.service" :value="x.service">{{ x.service || '(no service name)' }} · {{ x.instances }} process{{ x.instances === 1 ? '' : 'es' }}</SelectItem>
        </SelectContent>
      </Select>
    </div>
    <div class="mb-4 grid gap-4 lg:grid-cols-2">
      <div v-for="c in charts" :key="c.title" class="rounded-xl border bg-card p-4">
        <h3 class="mb-2 text-sm font-semibold">{{ c.title }}</h3>
        <EChart :option="c.option" height="200px" />
      </div>
    </div>
    <div class="overflow-x-auto rounded-xl border bg-card">
      <table class="w-full text-sm">
        <thead class="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
          <tr>
            <th class="px-4 py-2 font-medium">Process</th>
            <th class="px-3 py-2 font-medium">Runtime</th>
            <th class="px-3 py-2 text-right font-medium">CPU</th>
            <th class="px-3 py-2 text-right font-medium">RSS</th>
            <th class="px-3 py-2 text-right font-medium">Heap</th>
            <th class="px-3 py-2 text-right font-medium">Loop p99</th>
            <th class="px-3 py-2 text-right font-medium">Uptime</th>
            <th class="px-4 py-2 text-right font-medium">Last sample</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="i in instances" :key="`${i.environment}/${i.hostId}/${i.pid}`" class="border-b last:border-b-0">
            <td class="px-4 py-2"><span class="font-medium">{{ i.hostId }}</span> <span class="text-muted-foreground">pid {{ i.pid }}</span><div class="text-xs text-muted-foreground">{{ i.environment || '—' }}<template v-if="i.release"> · {{ i.release }}</template></div></td>
            <td class="px-3 py-2 text-muted-foreground">{{ i.runtime }} {{ i.runtimeVersion }}</td>
            <td class="px-3 py-2 text-right tabular-nums">{{ i.cpuPct === null ? '—' : `${i.cpuPct.toFixed(1)}%` }}</td>
            <td class="px-3 py-2 text-right tabular-nums">{{ i.rss === null ? '—' : formatBytes(i.rss) }}</td>
            <td class="px-3 py-2 text-right tabular-nums">{{ i.heapUsed === null ? '—' : `${formatBytes(i.heapUsed)} / ${formatBytes(i.heapTotal ?? 0)}` }}</td>
            <td class="px-3 py-2 text-right tabular-nums" :class="(i.eventLoopP99Ms ?? 0) > 100 ? 'text-red-600 dark:text-red-400' : ''">{{ formatMs(i.eventLoopP99Ms) }}</td>
            <td class="px-3 py-2 text-right tabular-nums text-muted-foreground">{{ formatUptime(i.uptimeSec) }}</td>
            <td class="px-4 py-2 text-right text-muted-foreground">{{ timeAgo(i.lastSeen) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </template>
</template>
