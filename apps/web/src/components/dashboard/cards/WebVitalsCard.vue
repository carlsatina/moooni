<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap, type DashboardCard } from '@/lib/api';
import { formatMs } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import { Skeleton } from '@/components/ui/skeleton';
import { periodOf, poll, rangeOf } from '../helpers';

const props = defineProps<{ card: DashboardCard; projectId: string }>();
const period = computed(() => periodOf(props.card) ?? '24h');
const vitals = useQuery({
  queryKey: ['dashboard', 'web-vitals', computed(() => props.projectId), period],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/performance/vitals', { params: { path: { projectId: props.projectId }, query: rangeOf(period.value) } })),
  refetchInterval: poll(120_000),
});
/** Thresholds (good ≤ first, poor > second), per web.dev, as on the performance page. */
const KEYS = [
  { k: 'lcp', label: 'LCP', good: 2500, poor: 4000 },
  { k: 'inp', label: 'INP', good: 200, poor: 500 },
  { k: 'cls', label: 'CLS', good: 0.1, poor: 0.25 },
  { k: 'ttfb', label: 'TTFB', good: 800, poor: 1800 },
] as const;
const rating = (t: (typeof KEYS)[number], v: number | null) =>
  v === null ? 'text-muted-foreground' : v <= t.good ? 'text-emerald-600 dark:text-emerald-400' : v <= t.poor ? 'text-amber-600 dark:text-amber-400' : 'text-red-600 dark:text-red-400';
const show = (t: (typeof KEYS)[number], v: number | null) => (v === null ? '—' : t.k === 'cls' ? v.toFixed(2) : formatMs(v));
const rows = computed(() => [...(vitals.data.value?.data ?? [])].sort((a, b) => b.count - a.count).slice(0, 6));
</script>

<template>
  <ErrorState v-if="vitals.error.value" :error="vitals.error.value" />
  <Skeleton v-else-if="vitals.isPending.value" class="h-32 w-full" />
  <p v-else-if="!rows.length" class="py-6 text-center text-sm text-muted-foreground">No page loads with Web Vitals in this period.</p>
  <table v-else class="w-full text-sm">
    <thead>
      <tr class="text-left text-xs text-muted-foreground">
        <th class="pb-1 font-medium">Page</th>
        <th v-for="t in KEYS" :key="t.k" class="pb-1 text-right font-medium">{{ t.label }}</th>
      </tr>
    </thead>
    <tbody class="divide-y">
      <tr v-for="r in rows" :key="r.name">
        <td class="max-w-0 truncate py-1.5 pr-2" :title="r.name">{{ r.name }}</td>
        <td v-for="t in KEYS" :key="t.k" class="py-1.5 text-right tabular-nums" :class="rating(t, r[t.k])">{{ show(t, r[t.k]) }}</td>
      </tr>
    </tbody>
  </table>
</template>
