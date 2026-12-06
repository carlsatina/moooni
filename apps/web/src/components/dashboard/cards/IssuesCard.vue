<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink } from 'vue-router';
import { api, unwrap, type DashboardCard } from '@/lib/api';
import { formatCompact, timeAgo } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import Sparkline from '@/components/app/Sparkline.vue';
import { Skeleton } from '@/components/ui/skeleton';
import { periodOf, poll } from '../helpers';

const props = defineProps<{ card: DashboardCard; projectId: string }>();
const period = computed(() => periodOf(props.card) ?? '24h');
const issues = useQuery({
  queryKey: ['dashboard', 'issues', computed(() => props.projectId), period],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/issues', {
        params: { path: { projectId: props.projectId }, query: { status: 'unresolved', period: period.value, sort: 'events', limit: 5 } },
      }),
    ),
  refetchInterval: poll(60_000),
});
</script>

<template>
  <ErrorState v-if="issues.error.value" :error="issues.error.value" />
  <Skeleton v-else-if="issues.isPending.value" class="h-32 w-full" />
  <p v-else-if="!issues.data.value?.data.length" class="py-6 text-center text-sm text-muted-foreground">No unresolved issues in this period.</p>
  <ul v-else class="divide-y">
    <li v-for="i in issues.data.value.data" :key="i.id">
      <RouterLink :to="`/issues/${i.id}`" class="flex items-center gap-3 py-2 hover:text-primary">
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm font-medium">{{ i.title }}</div>
          <div class="truncate text-xs text-muted-foreground">
            {{ i.culprit ?? i.exceptionType }} · {{ timeAgo(i.lastSeen) }}<span v-if="i.regressedAt" class="text-destructive"> · regressed</span>
          </div>
        </div>
        <Sparkline :values="i.hourly" :width="64" :height="20" label="events per hour, last 24 h" />
        <span class="w-12 text-right text-sm tabular-nums">{{ formatCompact(i.timesSeen) }}</span>
      </RouterLink>
    </li>
  </ul>
</template>
