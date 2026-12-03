<script setup lang="ts">
/** A tabbed "top N" table for one group of analytics dimensions; clicking a row adds it as a filter. */
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap, type AnalyticsDimension, type AnalyticsQuery } from '@/lib/api';
import { formatCompact, formatNumber } from '@/lib/format';
import { Skeleton } from '@/components/ui/skeleton';

const props = defineProps<{
  projectId: string;
  query: AnalyticsQuery;
  tabs: { dimension: AnalyticsDimension; label: string; column: string; filter?: keyof AnalyticsQuery }[];
}>();
const emit = defineEmits<{ filter: [key: keyof AnalyticsQuery, value: string] }>();

const active = ref(0);
const tab = computed(() => props.tabs[active.value]!);
const metric = computed<'events' | 'visitors'>(() => (tab.value.dimension === 'event' ? 'events' : 'visitors'));

const data = useQuery({
  queryKey: ['analytics-breakdown', () => props.projectId, () => tab.value.dimension, () => props.query],
  queryFn: ({ signal }) =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/breakdown/{dimension}', {
        params: { path: { projectId: props.projectId, dimension: tab.value.dimension }, query: { ...props.query, limit: 10 } },
        signal,
      }),
    ),
  enabled: () => !!props.projectId,
  placeholderData: (prev) => prev,
});
const rows = computed(() => data.data.value?.data ?? []);
const max = computed(() => Math.max(1, ...rows.value.map((r) => r[metric.value])));
</script>

<template>
  <div class="rounded-xl border bg-card">
    <div class="flex items-center gap-1 border-b px-2 pt-2" role="tablist">
      <button
        v-for="(t, i) in tabs"
        :key="t.dimension"
        role="tab"
        :aria-selected="i === active"
        class="-mb-px border-b-2 px-2.5 pb-2 text-sm"
        :class="i === active ? 'border-primary font-medium' : 'border-transparent text-muted-foreground hover:text-foreground'"
        @click="active = i"
      >
        {{ t.label }}
      </button>
    </div>
    <div class="flex justify-between px-4 pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
      <span>{{ tab.column }}</span>
      <span>{{ metric === 'events' ? 'Events' : 'Visitors' }}</span>
    </div>
    <div class="space-y-1 p-2">
      <template v-if="data.isPending.value">
        <Skeleton v-for="i in 5" :key="i" class="h-7 w-full" />
      </template>
      <p v-else-if="rows.length === 0" class="py-8 text-center text-sm text-muted-foreground">No data for this range.</p>
      <component
        :is="tab.filter ? 'button' : 'div'"
        v-for="r in rows"
        v-else
        :key="r.value"
        class="relative flex w-full items-center justify-between gap-3 overflow-hidden rounded-md px-2 py-1.5 text-left text-sm"
        :class="tab.filter ? 'hover:bg-accent/60' : ''"
        :title="tab.filter ? `Filter by ${r.value}` : r.value"
        @click="tab.filter && emit('filter', tab.filter, r.value)"
      >
        <span class="absolute inset-y-0 left-0 rounded-md bg-primary/10" :style="{ width: `${(r[metric] / max) * 100}%` }" />
        <span class="relative truncate">{{ r.value }}</span>
        <span class="relative shrink-0 tabular-nums" :title="formatNumber(r[metric])">{{ formatCompact(r[metric]) }}</span>
      </component>
    </div>
  </div>
</template>
