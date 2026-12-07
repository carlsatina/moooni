<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { ArrowLeft } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { usePerfFilters, useProjectApplications } from '@/composables/usePerfFilters';
import { formatThroughput, formatCompact, formatDateTime, formatMs, formatPercent, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import StatCard from '@/components/app/StatCard.vue';
import PerfChart from '@/components/app/PerfChart.vue';
import PerfFilters from '@/components/app/PerfFilters.vue';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const props = defineProps<{ projectId: string }>();
const route = useRoute();
const name = computed(() => (typeof route.query.name === 'string' ? route.query.name : ''));
const { range, kind, application, environment, params, key } = usePerfFilters();
const applications = useProjectApplications(() => props.projectId);

const detail = useQuery({
  queryKey: ['perf-transaction', () => props.projectId, name, key],
  queryFn: () => {
    const { kind: _k, ...p } = params();
    return unwrap(api.GET('/api/v1/projects/{projectId}/performance/transaction', { params: { path: { projectId: props.projectId }, query: { ...p, name: name.value } } }));
  },
  enabled: () => !!name.value,
  refetchInterval: () => (document.hidden ? false : 60_000),
});
const d = computed(() => detail.data.value?.data);
const s = computed(() => d.value?.stats);
const totalCodes = computed(() => (d.value?.statusCodes ?? []).reduce((a, b) => a + b.count, 0));
const codeTone = (c: number | null) => (c === null ? 'bg-muted-foreground/40' : c >= 500 ? 'bg-red-500' : c >= 400 ? 'bg-amber-500' : c >= 300 ? 'bg-sky-500' : 'bg-emerald-500');
const traceLink = (traceId: string) => `/traces/${traceId}`;
</script>

<template>
  <RouterLink :to="{ path: '/performance', query: { project: projectId, range, ...(application !== 'all' ? { app: application } : {}) } }" class="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
    <ArrowLeft class="size-4" /> Performance
  </RouterLink>
  <PageHeader :title="name || 'Transaction'" description="Latency distribution, throughput and sample traces for one transaction." />
  <div class="mb-4 flex flex-wrap items-center gap-2">
    <PerfFilters v-model:range="range" v-model:kind="kind" v-model:application="application" v-model:environment="environment" :applications="applications" hide-kind />
    <span v-if="s && !s.exact" class="text-xs text-muted-foreground">≈ percentiles from hourly rollups</span>
  </div>
  <ErrorState v-if="detail.error.value" :error="detail.error.value" class="mb-3" />

  <div class="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-6">
    <StatCard label="Count" :value="s ? formatCompact(s.count) : null" :loading="detail.isPending.value" />
    <StatCard label="Throughput" :value="s ? formatThroughput(s.throughput) : null" :loading="detail.isPending.value" />
    <StatCard label="p50" :value="s ? formatMs(s.p50) : null" :loading="detail.isPending.value" />
    <StatCard label="p95" :value="s ? formatMs(s.p95) : null" :loading="detail.isPending.value" />
    <StatCard label="p99" :value="s ? formatMs(s.p99) : null" :loading="detail.isPending.value" />
    <StatCard label="Error rate" :value="s ? formatPercent(s.errorRate, 2) : null" :tone="s && s.errorRate > 0.05 ? 'danger' : 'default'" :loading="detail.isPending.value" />
  </div>

  <template v-if="d">
    <div class="mb-4 grid gap-4 lg:grid-cols-[1fr_18rem]">
      <div class="rounded-xl border bg-card p-4"><PerfChart :points="d.series.points" :step-seconds="d.series.stepSeconds" /></div>
      <div class="rounded-xl border bg-card p-4">
        <h3 class="mb-3 text-sm font-semibold">Status codes</h3>
        <p v-if="!d.statusCodes.length" class="text-sm text-muted-foreground">No HTTP status recorded.</p>
        <div v-for="c in d.statusCodes" :key="String(c.status)" class="mb-2 text-sm">
          <div class="flex justify-between tabular-nums"><span class="font-medium">{{ c.status ?? 'none' }}</span><span class="text-muted-foreground">{{ formatCompact(c.count) }}</span></div>
          <div class="mt-1 h-1.5 overflow-hidden rounded bg-muted"><div class="h-full" :class="codeTone(c.status)" :style="{ width: `${(c.count / Math.max(1, totalCodes)) * 100}%` }" /></div>
        </div>
      </div>
    </div>

    <Tabs default-value="slowest">
      <TabsList>
        <TabsTrigger value="slowest">Slowest</TabsTrigger>
        <TabsTrigger value="recent">Recent</TabsTrigger>
      </TabsList>
      <TabsContent v-for="tab in ['slowest', 'recent'] as const" :key="tab" :value="tab" class="mt-4">
        <p v-if="!d[tab].length" class="rounded-xl border bg-card p-6 text-center text-sm text-muted-foreground">
          No samples. Individual transactions are kept for the raw retention period (7 days by default).
        </p>
        <div v-else class="overflow-hidden rounded-xl border bg-card">
          <RouterLink
            v-for="x in d[tab]"
            :key="x.spanId"
            :to="traceLink(x.traceId)"
            class="grid grid-cols-[8rem_1fr_6rem_5rem] items-center gap-4 border-b px-4 py-2.5 text-sm last:border-b-0 hover:bg-accent/40"
          >
            <span class="font-medium tabular-nums">{{ formatMs(x.durationMs) }}</span>
            <span class="truncate text-muted-foreground" :title="formatDateTime(x.ts)">{{ timeAgo(x.ts) }} · trace {{ x.traceId.slice(0, 12) }}…<template v-if="x.release"> · {{ x.release }}</template></span>
            <span class="text-right tabular-nums" :class="x.httpStatus && x.httpStatus >= 500 ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'">{{ x.httpStatus ?? '' }}</span>
            <span class="text-right text-xs" :class="x.status === 'ok' ? 'text-muted-foreground' : 'text-red-600 dark:text-red-400'">{{ x.status }}</span>
          </RouterLink>
        </div>
      </TabsContent>
    </Tabs>
  </template>
</template>
