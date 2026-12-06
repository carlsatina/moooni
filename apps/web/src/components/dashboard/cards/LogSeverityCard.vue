<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { formatCompact } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import SeverityBadge from '@/components/app/SeverityBadge.vue';
import { poll } from '../helpers';

const props = defineProps<{ orgId: string }>();
const overview = useQuery({
  queryKey: ['overview', computed(() => props.orgId)],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/overview', { params: { path: { orgId: props.orgId } } })),
  refetchInterval: poll(30_000),
});
const severities = ['FATAL', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'];
</script>

<template>
  <ErrorState v-if="overview.error.value" :error="overview.error.value" />
  <template v-else>
    <ul class="space-y-2">
      <li v-for="s in severities" :key="s" class="flex items-center justify-between text-sm">
        <SeverityBadge :severity="s" />
        <span class="tabular-nums text-muted-foreground">{{ formatCompact(overview.data.value?.logs24h[s] ?? 0) }}</span>
      </li>
    </ul>
    <p class="mt-4 text-xs text-muted-foreground">
      Active ingestion keys: <span class="font-medium text-foreground">{{ overview.data.value?.activeIngestionKeys ?? '—' }}</span>
    </p>
  </template>
</template>
