<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { Gauge } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { useProjectSelection } from '@/composables/useProjectSelection';
import { usePerfFilters, useProjectApplications } from '@/composables/usePerfFilters';
import { formatThroughput, formatCompact, formatMs, formatPercent } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import StatCard from '@/components/app/StatCard.vue';
import PerfChart from '@/components/app/PerfChart.vue';
import PerfFilters from '@/components/app/PerfFilters.vue';
import RuntimePanel from '@/components/app/RuntimePanel.vue';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const auth = useAuth();
const orgId = auth.currentOrg!.id;
const { projectId, projects } = useProjectSelection(orgId);
const { range, kind, application, environment, params, key } = usePerfFilters();
const applications = useProjectApplications(projectId);
// Applications belong to one project: another project starts with all of its applications.
watch(projectId, (_, before) => {
  if (before) application.value = 'all';
});
/** Rows are split per application only when the list spans several. */
const showApp = computed(() => application.value === 'all' && applications.value.length > 0);
const appLabel = (r: { applicationName: string | null; applicationId: string | null }) => r.applicationName ?? (r.applicationId ? 'Deleted application' : 'No application');
const sort = ref<'impact' | 'count' | 'p95' | 'errorRate'>('impact');
const live = () => (document.hidden ? false : 60_000);

const overview = useQuery({
  queryKey: ['perf-overview', projectId, key],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/performance/overview', { params: { path: { projectId: projectId.value }, query: params() } })),
  enabled: () => !!projectId.value,
  refetchInterval: live,
});
const list = useQuery({
  queryKey: ['perf-transactions', projectId, key, sort],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/performance/transactions', { params: { path: { projectId: projectId.value }, query: { ...params(), sort: sort.value, limit: 200 } } })),
  enabled: () => !!projectId.value,
  refetchInterval: live,
});
const vitalsRange = computed(() => (range.value === '30d' ? '7d' : range.value));
const vitals = useQuery({
  queryKey: ['perf-vitals', projectId, key],
  queryFn: () => {
    const p = params();
    if (range.value === '30d') p.from = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { kind: _k, ...q } = p;
    return unwrap(api.GET('/api/v1/projects/{projectId}/performance/vitals', { params: { path: { projectId: projectId.value }, query: q } }));
  },
  enabled: () => !!projectId.value,
});
const stats = computed(() => overview.data.value?.data.stats);
const rows = computed(() => list.data.value?.data ?? []);
/** A row's detail page keeps its application, so the same name in another application is not mixed in. */
const link = (name: string, applicationId: string | null) => {
  const app = application.value !== 'all' ? application.value : applications.value.length ? (applicationId ?? 'none') : undefined;
  return { path: `/performance/${projectId.value}/transaction`, query: { name, range: range.value, ...(app ? { app } : {}), ...(environment.value ? { env: environment.value } : {}) } };
};

/** Web Vitals thresholds (good ≤ first, poor > second), per web.dev. */
const VITALS = {
  lcp: { label: 'LCP', good: 2500, poor: 4000 },
  fcp: { label: 'FCP', good: 1800, poor: 3000 },
  inp: { label: 'INP', good: 200, poor: 500 },
  cls: { label: 'CLS', good: 0.1, poor: 0.25 },
  ttfb: { label: 'TTFB', good: 800, poor: 1800 },
} as const;
type VitalKey = keyof typeof VITALS;
const rating = (k: VitalKey, v: number | null) => (v === null ? '' : v <= VITALS[k].good ? 'text-emerald-600 dark:text-emerald-400' : v <= VITALS[k].poor ? 'text-amber-600 dark:text-amber-400' : 'text-red-600 dark:text-red-400');
const showVital = (k: VitalKey, v: number | null) => (v === null ? '—' : k === 'cls' ? v.toFixed(3) : formatMs(v));
</script>

<template>
  <PageHeader title="Performance" description="Transaction latency, throughput and errors across your services and pages, with Web Vitals and distributed traces." />

  <EmptyState v-if="projects.data.value && projects.data.value.data.length === 0" :icon="Gauge" title="No projects" description="Create a project first." />
  <template v-else>
    <div class="mb-4 flex flex-wrap items-center gap-2">
      <PerfFilters v-model:range="range" v-model:kind="kind" v-model:application="application" v-model:environment="environment" :applications="applications" />
      <span v-if="stats && !stats.exact" class="text-xs text-muted-foreground" title="Long ranges use hourly histograms: percentiles are within about 5 %.">≈ percentiles from hourly rollups</span>
    </div>
    <ErrorState v-if="overview.error.value" :error="overview.error.value" class="mb-3" />

    <div class="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
      <StatCard label="Transactions" :value="stats ? formatCompact(stats.count) : null" :loading="overview.isPending.value" />
      <StatCard label="Throughput" :value="stats ? formatThroughput(stats.throughput) : null" :loading="overview.isPending.value" />
      <StatCard label="p50" :value="stats ? formatMs(stats.p50) : null" :loading="overview.isPending.value" />
      <StatCard label="p95" :value="stats ? formatMs(stats.p95) : null" :loading="overview.isPending.value" />
      <StatCard label="Error rate" :value="stats ? formatPercent(stats.errorRate, 2) : null" :tone="stats && stats.errorRate > 0.05 ? 'danger' : 'default'" :loading="overview.isPending.value" />
    </div>
    <div v-if="overview.data.value" class="mb-4 rounded-xl border bg-card p-4">
      <PerfChart :points="overview.data.value.data.series.points" :step-seconds="overview.data.value.data.series.stepSeconds" />
    </div>

    <Tabs default-value="transactions">
      <TabsList>
        <TabsTrigger value="transactions">Transactions</TabsTrigger>
        <TabsTrigger value="vitals">Web Vitals</TabsTrigger>
        <TabsTrigger value="runtime">Node.js runtime</TabsTrigger>
      </TabsList>

      <TabsContent value="transactions" class="mt-4">
        <EmptyState
          v-if="list.data.value && !rows.length"
          :icon="Gauge"
          title="No transactions in this range"
          description="Set tracesSampleRate in the Node or browser SDK to start recording requests, page loads and jobs."
        />
        <div v-else-if="rows.length" class="overflow-x-auto rounded-xl border bg-card">
          <table class="w-full text-sm">
            <thead class="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th class="px-4 py-2 font-medium">Transaction</th>
                <th class="cursor-pointer px-3 py-2 text-right font-medium" :class="{ 'text-foreground': sort === 'count' }" @click="sort = 'count'">Count</th>
                <th class="px-3 py-2 text-right font-medium">Rate</th>
                <th class="px-3 py-2 text-right font-medium">p50</th>
                <th class="cursor-pointer px-3 py-2 text-right font-medium" :class="{ 'text-foreground': sort === 'p95' }" @click="sort = 'p95'">p95</th>
                <th class="px-3 py-2 text-right font-medium">p99</th>
                <th class="cursor-pointer px-3 py-2 text-right font-medium" :class="{ 'text-foreground': sort === 'errorRate' }" @click="sort = 'errorRate'">Errors</th>
                <th class="cursor-pointer px-4 py-2 font-medium" :class="{ 'text-foreground': sort === 'impact' }" @click="sort = 'impact'">Time spent</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in rows" :key="`${t.op}:${t.name}:${t.applicationId}`" class="border-b last:border-b-0 hover:bg-accent/40">
                <td class="max-w-md px-4 py-2">
                  <RouterLink :to="link(t.name, t.applicationId)" class="block truncate font-medium hover:underline" :title="t.name">{{ t.name }}</RouterLink>
                  <span class="text-xs text-muted-foreground">{{ t.op }}<template v-if="showApp"> · <span data-testid="tx-app">{{ appLabel(t) }}</span></template></span>
                </td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatCompact(t.count) }}</td>
                <td class="px-3 py-2 text-right tabular-nums text-muted-foreground">{{ formatThroughput(t.throughput) }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatMs(t.p50) }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatMs(t.p95) }}</td>
                <td class="px-3 py-2 text-right tabular-nums text-muted-foreground">{{ formatMs(t.p99) }}</td>
                <td class="px-3 py-2 text-right tabular-nums" :class="t.errorRate > 0.05 ? 'text-red-600 dark:text-red-400' : ''">{{ formatPercent(t.errorRate, 1) }}</td>
                <td class="px-4 py-2">
                  <div class="flex items-center gap-2">
                    <div class="h-1.5 w-24 overflow-hidden rounded bg-muted"><div class="h-full bg-primary" :style="{ width: `${Math.max(2, t.impact * 100)}%` }" /></div>
                    <span class="text-xs tabular-nums text-muted-foreground">{{ formatPercent(t.impact, 0) }}</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </TabsContent>

      <TabsContent value="vitals" class="mt-4">
        <p class="mb-3 text-sm text-muted-foreground">
          75th percentile per page over the {{ vitalsRange === '7d' ? 'last 7 days' : `selected range` }} (page loads; INP also from navigations).
          <span class="text-emerald-600 dark:text-emerald-400">Good</span> · <span class="text-amber-600 dark:text-amber-400">needs improvement</span> · <span class="text-red-600 dark:text-red-400">poor</span>.
        </p>
        <EmptyState v-if="vitals.data.value && !vitals.data.value.data.length" :icon="Gauge" title="No page loads recorded" description="Enable tracesSampleRate in the browser SDK to collect Web Vitals." />
        <div v-else-if="vitals.data.value" class="overflow-x-auto rounded-xl border bg-card">
          <table class="w-full text-sm">
            <thead class="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th class="px-4 py-2 font-medium">Page</th>
                <th class="px-3 py-2 text-right font-medium">Samples</th>
                <th v-for="(v, k) in VITALS" :key="k" class="px-3 py-2 text-right font-medium">{{ v.label }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in vitals.data.value.data" :key="`${r.name}:${r.applicationId}`" class="border-b last:border-b-0">
                <td class="max-w-md truncate px-4 py-2 font-medium">
                  <RouterLink :to="link(r.name, r.applicationId)" class="hover:underline">{{ r.name }}</RouterLink>
                  <span v-if="showApp" class="ml-2 text-xs font-normal text-muted-foreground">{{ appLabel(r) }}</span>
                </td>
                <td class="px-3 py-2 text-right tabular-nums text-muted-foreground">{{ formatCompact(r.count) }}</td>
                <td v-for="(_, k) in VITALS" :key="k" class="px-3 py-2 text-right font-medium tabular-nums" :class="rating(k, r[k])">{{ showVital(k, r[k]) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </TabsContent>
      <TabsContent value="runtime" class="mt-4">
        <RuntimePanel v-if="projectId" :project-id="projectId" :range="range" :environment="environment" />
      </TabsContent>
    </Tabs>
  </template>
</template>
