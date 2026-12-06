<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { formatCompact } from '@/lib/format';
import StatCard from '@/components/app/StatCard.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import { poll } from '../helpers';

const props = defineProps<{ orgId: string }>();
const overview = useQuery({
  queryKey: ['overview', computed(() => props.orgId)],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/overview', { params: { path: { orgId: props.orgId } } })),
  refetchInterval: poll(30_000),
});
const d = computed(() => overview.data.value);
const errors = computed(() => (d.value?.logs24h.ERROR ?? 0) + (d.value?.logs24h.FATAL ?? 0));
</script>

<template>
  <ErrorState v-if="overview.error.value" :error="overview.error.value" />
  <div v-else class="grid grid-cols-2 gap-3 @2xl:grid-cols-4">
    <StatCard label="Projects" :value="d?.projects" :loading="overview.isPending.value" />
    <StatCard label="Applications" :value="d?.applications" :loading="overview.isPending.value" />
    <StatCard label="Logs (24h)" :value="d ? formatCompact(d.logs24hTotal) : null" :loading="overview.isPending.value" />
    <StatCard
      label="Errors (24h)"
      :value="d ? formatCompact(errors) : null"
      :loading="overview.isPending.value"
      :tone="errors > 0 ? 'danger' : 'default'"
      hint="ERROR + FATAL log events"
    />
  </div>
</template>
