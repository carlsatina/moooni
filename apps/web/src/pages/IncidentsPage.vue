<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { Siren } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDuration, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import AlertSeverityBadge from '@/components/app/AlertSeverityBadge.vue';
import IncidentStatusBadge from '@/components/app/IncidentStatusBadge.vue';
import { Button } from '@/components/ui/button';

const auth = useAuth();
const orgId = auth.currentOrg!.id;
const status = ref<'active' | 'resolved' | 'all'>('active');
const incidents = useQuery({
  queryKey: ['incidents', orgId, status],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/incidents', { params: { path: { orgId }, query: { status: status.value } } })),
  refetchInterval: () => (document.hidden ? false : 15_000),
});
const rows = computed(() => incidents.data.value?.data ?? []);
const duration = (i: { openedAt: string; resolvedAt: string | null }) => formatDuration(((i.resolvedAt ? new Date(i.resolvedAt).getTime() : Date.now()) - new Date(i.openedAt).getTime()) / 1000);
</script>

<template>
  <PageHeader title="Incidents" description="Alerts grouped into incidents. Acknowledge to stop escalation; resolved incidents are kept for the record." />
  <div class="mb-4 flex gap-1">
    <Button v-for="s in ['active', 'resolved', 'all'] as const" :key="s" size="sm" :variant="status === s ? 'secondary' : 'ghost'" class="capitalize" @click="status = s">{{ s }}</Button>
  </div>
  <ErrorState v-if="incidents.error.value" :error="incidents.error.value" class="mb-3" />
  <div v-if="incidents.isPending.value" class="rounded-xl border bg-card p-8 text-center text-sm text-muted-foreground">Loading…</div>
  <EmptyState v-else-if="!rows.length" :icon="Siren" :title="status === 'active' ? 'No active incidents' : 'No incidents'" :description="status === 'active' ? 'All clear. Incidents appear here when an alert rule fires.' : undefined" />
  <div v-else class="overflow-hidden rounded-xl border bg-card">
    <RouterLink v-for="i in rows" :key="i.id" :to="`/incidents/${i.id}`" class="flex items-center gap-4 border-b px-4 py-3 last:border-b-0 hover:bg-accent/40">
      <AlertSeverityBadge :severity="i.severity" />
      <div class="min-w-0 flex-1">
        <div class="truncate font-medium">{{ i.title }}</div>
        <div class="truncate text-xs text-muted-foreground">
          {{ i.projectName }} · opened {{ timeAgo(i.openedAt) }} · {{ duration(i) }}
          · {{ i.status === 'RESOLVED' ? `${i.alerts} alert${i.alerts === 1 ? '' : 's'}` : `${i.firing} of ${i.alerts} alert${i.alerts === 1 ? '' : 's'} firing` }}
          <template v-if="i.assignee"> · {{ i.assignee.name }}</template>
        </div>
      </div>
      <IncidentStatusBadge :status="i.status" />
    </RouterLink>
  </div>
</template>
