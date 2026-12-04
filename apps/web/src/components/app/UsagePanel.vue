<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { formatNumber } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import UsageReport from '@/components/app/UsageReport.vue';

/** Accepted events this month against the organization's quota, and per day / event type (ADR 0026). */
const props = defineProps<{ orgId: string }>();
const q = useQuery({
  queryKey: ['usage', () => props.orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/usage', { params: { path: { orgId: props.orgId }, query: { days: 30 } } })),
  refetchInterval: 60_000,
});
const u = computed(() => q.data.value?.data);
const pct = computed(() => (u.value?.monthlyEventQuota ? Math.min(100, (u.value.monthToDate / u.value.monthlyEventQuota) * 100) : null));

const byType = computed(() => {
  const totals = new Map<string, number>();
  for (const r of u.value?.daily ?? []) totals.set(r.eventType, (totals.get(r.eventType) ?? 0) + r.events);
  return [...totals].sort((a, b) => b[1] - a[1]);
});
const chart = computed(() => {
  const days = [...new Set((u.value?.daily ?? []).map((r) => r.day))].sort();
  const types = byType.value.map(([t]) => t);
  const val = (day: string, t: string) => (u.value?.daily ?? []).filter((r) => r.day === day && r.eventType === t).reduce((a, r) => a + r.events, 0);
  return {
    tooltip: { trigger: 'axis' },
    legend: { bottom: 0 },
    grid: { left: 48, right: 12, top: 12, bottom: 36 },
    xAxis: { type: 'category', data: days },
    yAxis: { type: 'value' },
    series: types.map((t) => ({ name: t, type: 'bar', stack: 'events', data: days.map((d) => val(d, t)) })),
  };
});
</script>

<template>
  <section class="rounded-xl border bg-card p-5 lg:col-span-2" aria-labelledby="usage-title">
    <h2 id="usage-title" class="font-semibold">Usage</h2>
    <ErrorState v-if="q.error.value" :error="q.error.value" class="mt-3" />
    <template v-else-if="u">
      <p v-if="u.suspended" class="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
        Ingestion is suspended for this organization{{ u.suspendedReason ? `: ${u.suspendedReason}` : '' }}. Contact the platform administrator.
      </p>
      <div class="mt-3 flex flex-wrap items-baseline gap-x-2 text-sm">
        <span class="text-2xl font-semibold tabular-nums">{{ formatNumber(u.monthToDate) }}</span>
        <span class="text-muted-foreground">
          events accepted in {{ u.month }}{{ u.monthlyEventQuota !== null ? ` of ${formatNumber(u.monthlyEventQuota)} included` : ' (no quota)' }}
        </span>
      </div>
      <div v-if="pct !== null" class="mt-2 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" :aria-valuenow="Math.round(pct)" aria-valuemin="0" aria-valuemax="100" aria-label="Monthly quota used">
        <div class="h-full rounded-full" :class="pct >= 100 ? 'bg-destructive' : pct >= 80 ? 'bg-amber-500' : 'bg-primary'" :style="{ width: `${pct}%` }" />
      </div>
      <p v-if="pct !== null && pct >= 100" class="mt-1 text-xs text-destructive">Quota reached: new events are refused until the month ends.</p>
      <div v-if="u.daily.length" class="mt-4">
        <div class="mb-1 text-xs text-muted-foreground">Last 30 days by event type</div>
        <EChart :option="chart" class="h-56" />
      </div>
      <p v-else class="mt-4 text-sm text-muted-foreground">No events accepted in the last 30 days.</p>
      <UsageReport :org-id="orgId" />
    </template>
    <p v-else class="mt-3 text-sm text-muted-foreground">Loading usage…</p>
  </section>
</template>
