<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap, type DashboardCard } from '@/lib/api';
import { formatCompact } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import { Skeleton } from '@/components/ui/skeleton';
import { periodOf, poll, rangeOf } from '../helpers';

const props = defineProps<{ card: DashboardCard; projectId: string }>();
const period = computed(() => periodOf(props.card) ?? '7d');
const pages = useQuery({
  queryKey: ['dashboard', 'top-pages', computed(() => props.projectId), period],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/breakdown/{dimension}', {
        params: { path: { projectId: props.projectId, dimension: 'path' }, query: { ...rangeOf(period.value), limit: 8 } },
      }),
    ),
  refetchInterval: poll(60_000),
});
const max = computed(() => Math.max(1, ...(pages.data.value?.data ?? []).map((r) => r.visitors)));
</script>

<template>
  <ErrorState v-if="pages.error.value" :error="pages.error.value" />
  <Skeleton v-else-if="pages.isPending.value" class="h-32 w-full" />
  <p v-else-if="!pages.data.value?.data.length" class="py-6 text-center text-sm text-muted-foreground">No page views in this period.</p>
  <ul v-else class="space-y-1">
    <li v-for="r in pages.data.value.data" :key="r.value" class="relative flex items-center justify-between rounded px-2 py-1 text-sm">
      <span class="absolute inset-y-0 left-0 rounded bg-primary/10" :style="{ width: `${(r.visitors / max) * 100}%` }" />
      <span class="relative truncate" :title="r.value">{{ r.value }}</span>
      <span class="relative ml-2 tabular-nums text-muted-foreground">{{ formatCompact(r.visitors) }}</span>
    </li>
  </ul>
</template>
