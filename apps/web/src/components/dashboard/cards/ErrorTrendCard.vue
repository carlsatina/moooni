<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap, type DashboardCard } from '@/lib/api';
import { formatCompact, formatNumber } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import { periodOf, poll, rangeOf } from '../helpers';

const props = defineProps<{ card: DashboardCard; projectId: string }>();
const period = computed(() => periodOf(props.card) ?? '24h');
const hist = useQuery({
  queryKey: ['dashboard', 'error-trend', computed(() => props.projectId), period],
  queryFn: async () => {
    const range = rangeOf(period.value);
    const r = await unwrap(
      api.GET('/api/v1/projects/{projectId}/logs/histogram', {
        params: { path: { projectId: props.projectId }, query: { ...range, minSeverity: 'ERROR', buckets: period.value === '24h' ? 48 : 60 } },
      }),
    );
    return { ...r, range };
  },
  refetchInterval: poll(60_000),
});
const points = computed(() => (hist.data.value?.data ?? []).map((b) => [b.ts, (b.counts.ERROR ?? 0) + (b.counts.FATAL ?? 0)] as const));
const total = computed(() => points.value.reduce((a, [, n]) => a + n, 0));
const option = computed(() => ({
  grid: { left: 4, right: 4, top: 8, bottom: 0, containLabel: true },
  xAxis: { type: 'time', min: hist.data.value?.range.from, max: hist.data.value?.range.to },
  yAxis: { minInterval: 1 },
  tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatNumber(v) },
  series: [{ name: 'Errors', type: 'bar', barMaxWidth: 14, itemStyle: { color: 'rgba(239,68,68,0.7)', borderRadius: [2, 2, 0, 0] }, data: points.value }],
}));
</script>

<template>
  <ErrorState v-if="hist.error.value" :error="hist.error.value" />
  <template v-else>
    <div class="mb-1 text-2xl font-semibold tabular-nums" :class="{ 'text-destructive': total > 0 }">
      {{ hist.data.value ? formatCompact(total) : '—' }}
      <span class="text-xs font-normal text-muted-foreground">error and fatal events</span>
    </div>
    <EChart :option="option" height="160px" />
  </template>
</template>
