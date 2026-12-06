<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink } from 'vue-router';
import { api, unwrap, type DashboardCard } from '@/lib/api';
import { formatCompact, formatMs, formatPercent } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import { Skeleton } from '@/components/ui/skeleton';
import { periodOf, poll, rangeOf } from '../helpers';

const props = defineProps<{ card: DashboardCard; projectId: string }>();
const period = computed(() => periodOf(props.card) ?? '24h');
const tx = useQuery({
  queryKey: ['dashboard', 'slow-transactions', computed(() => props.projectId), period],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/performance/transactions', {
        params: { path: { projectId: props.projectId }, query: { ...rangeOf(period.value), sort: 'p95', limit: 6 } },
      }),
    ),
  refetchInterval: poll(60_000),
});
</script>

<template>
  <ErrorState v-if="tx.error.value" :error="tx.error.value" />
  <Skeleton v-else-if="tx.isPending.value" class="h-32 w-full" />
  <p v-else-if="!tx.data.value?.data.length" class="py-6 text-center text-sm text-muted-foreground">No transactions in this period.</p>
  <table v-else class="w-full text-sm">
    <thead>
      <tr class="text-left text-xs text-muted-foreground">
        <th class="pb-1 font-medium">Transaction</th>
        <th class="pb-1 text-right font-medium">p95</th>
        <th class="pb-1 text-right font-medium">Calls</th>
        <th class="pb-1 text-right font-medium">Errors</th>
      </tr>
    </thead>
    <tbody class="divide-y">
      <tr v-for="t in tx.data.value.data" :key="`${t.op}:${t.name}`">
        <td class="max-w-0 truncate py-1.5 pr-2">
          <RouterLink :to="{ path: `/performance/${projectId}/transaction`, query: { name: t.name } }" class="hover:text-primary" :title="t.name">{{ t.name }}</RouterLink>
        </td>
        <td class="py-1.5 text-right tabular-nums">{{ formatMs(t.p95) }}</td>
        <td class="py-1.5 text-right tabular-nums text-muted-foreground">{{ formatCompact(t.count) }}</td>
        <td class="py-1.5 text-right tabular-nums" :class="t.errorRate > 0.05 ? 'text-destructive' : 'text-muted-foreground'">{{ formatPercent(t.errorRate) }}</td>
      </tr>
    </tbody>
  </table>
</template>
