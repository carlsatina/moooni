<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink } from 'vue-router';
import { api, unwrap } from '@/lib/api';
import ErrorState from '@/components/app/ErrorState.vue';
import UsageBar from '@/components/app/UsageBar.vue';
import { Skeleton } from '@/components/ui/skeleton';
import { poll } from '../helpers';

const props = defineProps<{ projectId: string }>();
const servers = useQuery({
  queryKey: ['servers', computed(() => props.projectId)],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/servers', { params: { path: { projectId: props.projectId } } })),
  refetchInterval: poll(30_000),
});
const rows = computed(() => [...(servers.data.value?.data ?? [])].sort((a, b) => (a.status === b.status ? a.hostname.localeCompare(b.hostname) : a.status === 'offline' ? -1 : 1)));
const offline = computed(() => rows.value.filter((r) => r.status === 'offline').length);
</script>

<template>
  <ErrorState v-if="servers.error.value" :error="servers.error.value" />
  <Skeleton v-else-if="servers.isPending.value" class="h-24 w-full" />
  <p v-else-if="!rows.length" class="py-6 text-center text-sm text-muted-foreground">No servers report to this project.</p>
  <template v-else>
    <p class="mb-2 text-sm" :class="offline ? 'font-medium text-destructive' : 'text-muted-foreground'">
      {{ offline ? `${offline} of ${rows.length} offline` : `All ${rows.length} servers online` }}
    </p>
    <ul class="space-y-2.5">
      <li v-for="r in rows.slice(0, 6)" :key="r.id">
        <RouterLink :to="`/infrastructure/${projectId}/servers/${r.id}`" class="mb-1 flex items-center gap-2 text-sm hover:text-primary">
          <span class="size-2 rounded-full" :class="r.status === 'online' ? 'bg-emerald-500' : 'bg-red-500'" :title="r.status" />
          <span class="truncate font-medium">{{ r.hostname }}</span>
        </RouterLink>
        <div v-if="r.status === 'online'" class="grid grid-cols-3 gap-2 text-[11px] text-muted-foreground">
          <div>CPU <UsageBar :value="r.latest?.cpuPct" :label="`CPU ${r.hostname}`" /></div>
          <div>Mem <UsageBar :value="r.latest?.memPct" :label="`Memory ${r.hostname}`" /></div>
          <div>Disk <UsageBar :value="r.latest?.diskUsedPct" :label="`Disk ${r.hostname}`" /></div>
        </div>
      </li>
    </ul>
    <p v-if="rows.length > 6" class="mt-1 text-xs text-muted-foreground">and {{ rows.length - 6 }} more</p>
  </template>
</template>
