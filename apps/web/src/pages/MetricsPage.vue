<script setup lang="ts">
/** Application metrics from OpenTelemetry (ADR 0046): pick a metric, an aggregation, a grouping and filters. */
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { LineChart, Search, X } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { useProjectSelection } from '@/composables/useProjectSelection';
import { formatBytes, formatMs, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const auth = useAuth();
const route = useRoute();
const router = useRouter();
const orgId = auth.currentOrg!.id;
const { projectId, projects } = useProjectSelection(orgId);

const RANGES = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 } as const;
type Range = keyof typeof RANGES;
const AGG_LABEL: Record<string, string> = {
  avg: 'Average', min: 'Minimum', max: 'Maximum', sum: 'Sum of series', rate: 'Rate per second', increase: 'Increase per interval',
  p50: 'p50 (median)', p90: 'p90', p95: 'p95', p99: 'p99',
};
const SHAPE_LABEL: Record<string, string> = { gauge: 'gauge', counter: 'counter', histogram: 'histogram' };

// State lives in the URL, so a chart can be shared.
const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '');
const range = computed<Range>(() => (q('range') in RANGES ? (q('range') as Range) : '24h'));
const metric = computed(() => q('metric'));
const agg = computed(() => q('agg'));
const groupBy = computed(() => q('by'));
const filters = computed(() => [route.query.f ?? []].flat().filter((x): x is string => typeof x === 'string' && x.includes('=')));
const set = (patch: Record<string, string | string[] | undefined>) => router.replace({ query: { ...route.query, ...patch } });

const span = () => ({ from: new Date(Date.now() - RANGES[range.value]).toISOString(), to: new Date().toISOString() });
const live = () => (document.hidden ? false : 60_000);

const catalog = useQuery({
  queryKey: ['app-metrics', projectId, range],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/app-metrics', { params: { path: { projectId: projectId.value }, query: span() } })),
  enabled: () => !!projectId.value,
  refetchInterval: live,
});
const search = ref('');
const list = computed(() => (catalog.data.value?.data ?? []).filter((m) => m.name.toLowerCase().includes(search.value.trim().toLowerCase())));
const selected = computed(() => catalog.data.value?.data.find((m) => m.name === metric.value) ?? null);
// Pick the first metric when none (or one that is gone) is selected.
watch(
  () => catalog.data.value,
  (d) => {
    if (d && d.data.length && !d.data.some((m) => m.name === metric.value)) set({ metric: d.data[0]!.name, agg: undefined, by: undefined, f: undefined });
  },
);
const pick = (name: string) => set({ metric: name, agg: undefined, by: undefined, f: undefined });
const aggregation = computed(() => (selected.value?.aggregations.includes(agg.value) ? agg.value : (selected.value?.aggregations[0] ?? '')));

const attributes = useQuery({
  queryKey: ['app-metric-attrs', projectId, range, metric],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/app-metrics/attributes', { params: { path: { projectId: projectId.value }, query: { ...span(), name: metric.value } } })),
  enabled: () => !!projectId.value && !!selected.value,
});
const keys = computed(() => attributes.data.value?.data ?? []);

const chart = useQuery({
  queryKey: ['app-metric-query', projectId, range, metric, aggregation, groupBy, filters],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/app-metrics/query', {
        params: {
          path: { projectId: projectId.value },
          query: { ...span(), name: metric.value, agg: aggregation.value, ...(groupBy.value ? { groupBy: groupBy.value } : {}), ...(filters.value.length ? { filter: filters.value } : {}) },
        },
      }),
    ),
  enabled: () => !!projectId.value && !!selected.value && !!aggregation.value,
  refetchInterval: live,
});

// Filters: key and value pickers.
const fKey = ref('');
const fValue = ref('');
const valuesOf = (key: string) => keys.value.find((k) => k.key === key)?.values ?? [];
function addFilter() {
  if (!fKey.value || !fValue.value) return;
  const f = `${fKey.value}=${fValue.value}`;
  set({ f: [...filters.value.filter((x) => !x.startsWith(`${fKey.value}=`)), f] });
  fKey.value = '';
  fValue.value = '';
}
const removeFilter = (f: string) => set({ f: filters.value.filter((x) => x !== f) });

/** Values in the metric's unit (UCUM as OpenTelemetry uses it); rates per second. */
function formatter(unit: string, a: string): (v: number) => string {
  const per = a === 'rate' ? '/s' : '';
  const n = (v: number) => (Math.abs(v) >= 1000 ? Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(v) : Number(v.toPrecision(3)).toString());
  if (a === 'rate') return (v) => `${n(v)}${per}`;
  if (unit === 's') return (v) => (v === 0 ? '0' : formatMs(v * 1000));
  if (unit === 'ms') return (v) => (v === 0 ? '0' : formatMs(v));
  if (unit === 'By') return (v) => formatBytes(v);
  if (unit === '%') return (v) => `${n(v)}%`;
  const label = unit && !/^\{.*\}$/.test(unit) && unit !== '1' ? ` ${unit}` : '';
  return (v) => `${n(v)}${label}`;
}
const option = computed(() => {
  const d = chart.data.value;
  if (!d) return null;
  const fmt = formatter(d.unit, d.agg);
  const half = (d.stepSeconds * 1000) / 2;
  const first = d.groups[0]?.points;
  const sparse = (d.groups[0]?.points.filter((p) => p.value !== null).length ?? 0) < 40;
  return {
    xAxis: first?.length ? { type: 'time', min: Date.parse(first[0]!.ts), max: Date.parse(first.at(-1)!.ts) + 2 * half } : { type: 'time' },
    legend: d.groups.length > 1 ? { top: 0, left: 0, type: 'scroll' } : undefined,
    grid: { left: 8, right: 8, top: d.groups.length > 1 ? 36 : 16, bottom: 4, containLabel: true },
    tooltip: { trigger: 'axis', valueFormatter: (v: number | null) => (v === null || v === undefined ? '—' : fmt(v)) },
    yAxis: { type: 'value', axisLabel: { formatter: (v: number) => fmt(v) } },
    series: d.groups.map((g) => ({
      name: g.group || metric.value,
      type: 'line',
      showSymbol: sparse,
      symbolSize: 4,
      connectNulls: false,
      data: g.points.map((p) => [Date.parse(p.ts) + half, p.value]),
    })),
  };
});
const endpoint = `${typeof location !== 'undefined' ? location.origin : ''}/api/v1/ingest/otlp`;
</script>

<template>
  <PageHeader title="Metrics" description="Application metrics your services send with OpenTelemetry: counters, gauges and histograms.">
    <template #actions>
      <Select :model-value="range" @update:model-value="(v) => set({ range: String(v) })">
        <SelectTrigger class="w-28" aria-label="Time range"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="1h">Last hour</SelectItem>
          <SelectItem value="6h">6 hours</SelectItem>
          <SelectItem value="24h">24 hours</SelectItem>
          <SelectItem value="7d">7 days</SelectItem>
          <SelectItem value="30d">30 days</SelectItem>
        </SelectContent>
      </Select>
    </template>
  </PageHeader>

  <EmptyState v-if="projects.data.value && projects.data.value.data.length === 0" :icon="LineChart" title="No projects" description="Create a project first." />
  <ErrorState v-else-if="catalog.error.value" :error="catalog.error.value" />
  <div v-else-if="catalog.isPending.value" class="rounded-xl border bg-card p-8 text-center text-sm text-muted-foreground">Loading…</div>
  <EmptyState v-else-if="!catalog.data.value?.data.length" :icon="LineChart" title="No metrics in this range" description="Point your OpenTelemetry SDK or Collector at Moooni with a server ingestion key of this project.">
    <pre class="max-w-full overflow-x-auto rounded-lg bg-muted p-3 text-left text-xs">OTEL_EXPORTER_OTLP_ENDPOINT={{ endpoint }}
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer &lt;server ingestion key&gt;
OTEL_METRICS_EXPORTER=otlp</pre>
  </EmptyState>
  <div v-else class="grid gap-4 lg:grid-cols-[18rem_1fr]">
    <aside class="rounded-xl border bg-card" aria-label="Metrics">
      <div class="relative border-b p-2">
        <Search class="absolute top-1/2 left-4 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input v-model="search" class="pl-8" placeholder="Search metrics" aria-label="Search metrics" />
      </div>
      <ul class="max-h-[32rem] overflow-y-auto py-1">
        <li v-for="m in list" :key="m.name">
          <button
            type="button"
            class="w-full px-3 py-2 text-left hover:bg-accent/50"
            :class="m.name === metric ? 'bg-accent' : ''"
            :aria-current="m.name === metric ? 'true' : undefined"
            data-testid="metric-item"
            @click="pick(m.name)"
          >
            <div class="truncate font-mono text-sm">{{ m.name }}</div>
            <div class="text-xs text-muted-foreground">{{ SHAPE_LABEL[m.shape] }}<template v-if="m.unit"> · {{ m.unit }}</template> · {{ m.series }} series</div>
          </button>
        </li>
        <li v-if="!list.length" class="px-3 py-4 text-center text-sm text-muted-foreground">No match.</li>
      </ul>
    </aside>

    <section v-if="selected" class="min-w-0 rounded-xl border bg-card p-4" :aria-label="selected.name">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="min-w-0">
          <h2 class="truncate font-mono font-medium">{{ selected.name }}</h2>
          <p class="text-xs text-muted-foreground">
            {{ SHAPE_LABEL[selected.shape] }}<template v-if="selected.unit"> · {{ selected.unit }}</template> · {{ selected.services.join(', ') || 'no service' }} · last data {{ timeAgo(selected.lastSeen) }}
          </p>
        </div>
      </div>

      <div class="mt-3 flex flex-wrap items-center gap-2">
        <Select :model-value="aggregation" @update:model-value="(v) => set({ agg: String(v) })">
          <SelectTrigger class="w-48" aria-label="Aggregation"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem v-for="a in selected.aggregations" :key="a" :value="a">{{ AGG_LABEL[a] ?? a }}</SelectItem></SelectContent>
        </Select>
        <Select :model-value="groupBy || '__none'" @update:model-value="(v) => set({ by: v === '__none' ? undefined : String(v) })">
          <SelectTrigger class="w-48" aria-label="Group by"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="__none">No grouping</SelectItem>
            <SelectItem v-for="k in keys" :key="k.key" :value="k.key">by {{ k.key }}</SelectItem>
          </SelectContent>
        </Select>
        <span class="mx-1 h-6 w-px bg-border" />
        <Select v-model="fKey">
          <SelectTrigger class="w-40" aria-label="Filter key"><SelectValue placeholder="Filter…" /></SelectTrigger>
          <SelectContent><SelectItem v-for="k in keys" :key="k.key" :value="k.key">{{ k.key }}</SelectItem></SelectContent>
        </Select>
        <Select v-if="fKey" v-model="fValue">
          <SelectTrigger class="w-40" aria-label="Filter value"><SelectValue placeholder="Value" /></SelectTrigger>
          <SelectContent><SelectItem v-for="v in valuesOf(fKey)" :key="v.value" :value="v.value">{{ v.value }}</SelectItem></SelectContent>
        </Select>
        <Button v-if="fKey" size="sm" variant="outline" :disabled="!fValue" @click="addFilter">Add filter</Button>
      </div>
      <div v-if="filters.length" class="mt-2 flex flex-wrap gap-1.5">
        <span v-for="f in filters" :key="f" class="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-mono text-xs" data-testid="metric-filter">
          {{ f }}
          <button type="button" :aria-label="`Remove filter ${f}`" class="text-muted-foreground hover:text-foreground" @click="removeFilter(f)"><X class="size-3" /></button>
        </span>
      </div>

      <ErrorState v-if="chart.error.value" :error="chart.error.value" class="mt-3" />
      <div v-else-if="chart.data.value && !chart.data.value.groups.length" class="mt-4 rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">No data for these filters in this range.</div>
      <div v-else-if="option" class="mt-4" data-testid="metric-chart">
        <EChart :option="option" height="320px" />
        <p class="mt-2 text-xs text-muted-foreground">
          {{ chart.data.value!.series }} series · one point per {{ chart.data.value!.stepSeconds >= 3600 ? `${chart.data.value!.stepSeconds / 3600} h` : `${chart.data.value!.stepSeconds / 60} min` }}
          <template v-if="chart.data.value!.truncated"> · showing the 10 largest groups</template>
        </p>
      </div>
    </section>
  </div>
</template>
