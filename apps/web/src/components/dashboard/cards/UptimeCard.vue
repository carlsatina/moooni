<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink } from 'vue-router';
import { api, unwrap } from '@/lib/api';
import { formatMs } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import MonitorStatus from '@/components/app/MonitorStatus.vue';
import { Skeleton } from '@/components/ui/skeleton';
import { poll } from '../helpers';

const props = defineProps<{ projectId: string }>();
const monitors = useQuery({
  queryKey: ['monitors', computed(() => props.projectId)],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/monitors', { params: { path: { projectId: props.projectId } } })),
  refetchInterval: poll(15_000),
});
const ORDER: Record<string, number> = { down: 0, pending: 1, unknown: 2, up: 3, paused: 4 };
const rows = computed(() => [...(monitors.data.value?.data ?? [])].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || a.name.localeCompare(b.name)));
const down = computed(() => rows.value.filter((m) => m.status === 'down' && !m.inMaintenance).length);
</script>

<template>
  <ErrorState v-if="monitors.error.value" :error="monitors.error.value" />
  <Skeleton v-else-if="monitors.isPending.value" class="h-24 w-full" />
  <p v-else-if="!rows.length" class="py-6 text-center text-sm text-muted-foreground">No monitors in this project.</p>
  <template v-else>
    <p class="mb-2 text-sm" :class="down ? 'font-medium text-destructive' : 'text-muted-foreground'">
      {{ down ? `${down} of ${rows.length} down` : `All ${rows.length} monitors up` }}
    </p>
    <ul class="divide-y">
      <li v-for="m in rows.slice(0, 8)" :key="m.id">
        <RouterLink :to="`/uptime/${projectId}/monitors/${m.id}`" class="flex items-center gap-2 py-1.5 text-sm hover:text-primary">
          <MonitorStatus :status="m.status" :maintenance="m.inMaintenance" />
          <span class="min-w-0 flex-1 truncate">{{ m.name }}</span>
          <span class="text-xs tabular-nums text-muted-foreground">{{ m.uptime24h === null ? '—' : `${m.uptime24h.toFixed(2)} %` }}</span>
          <span class="w-14 text-right text-xs tabular-nums text-muted-foreground">{{ formatMs(m.lastLatencyMs) }}</span>
        </RouterLink>
      </li>
    </ul>
    <p v-if="rows.length > 8" class="mt-1 text-xs text-muted-foreground">and {{ rows.length - 8 }} more</p>
  </template>
</template>
