<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap, type DashboardCard } from '@/lib/api';
import { formatCompact, formatNumber } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import { periodOf, poll, rangeOf } from '../helpers';

const props = defineProps<{ card: DashboardCard; projectId: string }>();
const period = computed(() => periodOf(props.card) ?? '7d');
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const data = useQuery({
  queryKey: ['dashboard', 'visitors', computed(() => props.projectId), period],
  queryFn: async () => {
    const range = rangeOf(period.value);
    const path = { projectId: props.projectId };
    const [summary, series] = await Promise.all([
      unwrap(api.GET('/api/v1/projects/{projectId}/analytics/summary', { params: { path, query: range } })),
      unwrap(api.GET('/api/v1/projects/{projectId}/analytics/timeseries', { params: { path, query: { ...range, tz } } })),
    ]);
    return { summary, series, range };
  },
  refetchInterval: poll(60_000),
});
const change = (cur: number, prev: number) => (prev ? Math.round(((cur - prev) / prev) * 100) : null);
const stats = computed(() => {
  const s = data.data.value?.summary;
  if (!s) return [];
  return [
    { label: 'Visitors', value: s.data.visitors, delta: change(s.data.visitors, s.previous.visitors) },
    { label: 'Page views', value: s.data.pageviews, delta: change(s.data.pageviews, s.previous.pageviews) },
  ];
});
const option = computed(() => {
  const pts = data.data.value?.series.data ?? [];
  return {
    grid: { left: 4, right: 4, top: 8, bottom: 0, containLabel: true },
    xAxis: { type: 'time', min: data.data.value?.range.from, max: data.data.value?.range.to },
    yAxis: { minInterval: 1 },
    tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatNumber(v) },
    series: [
      { name: 'Page views', type: 'bar', barMaxWidth: 14, itemStyle: { color: 'rgba(99,102,241,0.35)', borderRadius: [2, 2, 0, 0] }, data: pts.map((p) => [p.ts, p.pageviews]) },
      { name: 'Visitors', type: 'line', smooth: true, showSymbol: false, lineStyle: { width: 2, color: '#6366f1' }, itemStyle: { color: '#6366f1' }, data: pts.map((p) => [p.ts, p.visitors]) },
    ],
  };
});
</script>

<template>
  <ErrorState v-if="data.error.value" :error="data.error.value" />
  <template v-else>
    <div class="mb-1 flex gap-6">
      <div v-for="s in stats" :key="s.label">
        <div class="text-xs text-muted-foreground">{{ s.label }}</div>
        <div class="text-xl font-semibold tabular-nums">
          {{ formatCompact(s.value) }}
          <span v-if="s.delta !== null" class="text-xs font-normal" :class="s.delta >= 0 ? 'text-success' : 'text-destructive'">
            {{ s.delta >= 0 ? '+' : '' }}{{ s.delta }} %
          </span>
        </div>
      </div>
    </div>
    <EChart :option="option" height="150px" />
  </template>
</template>
