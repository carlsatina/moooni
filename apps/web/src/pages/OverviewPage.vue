<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink } from 'vue-router';
import { ArrowRight } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatCompact } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import StatCard from '@/components/app/StatCard.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import SeverityBadge from '@/components/app/SeverityBadge.vue';
import { Button } from '@/components/ui/button';

const auth = useAuth();
const orgId = computed(() => auth.currentOrg!.id);
const overview = useQuery({
  queryKey: ['overview', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/overview', { params: { path: { orgId: orgId.value } } })),
  refetchInterval: 30_000,
});
const projects = useQuery({
  queryKey: ['projects', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId: orgId.value } } })),
});
const severities = ['FATAL', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'];
const errors24h = computed(() => (overview.data.value?.logs24h.ERROR ?? 0) + (overview.data.value?.logs24h.FATAL ?? 0));
</script>

<template>
  <PageHeader :title="auth.currentOrg?.name ?? 'Overview'" description="What is happening across this organization right now." />
  <ErrorState v-if="overview.error.value" :error="overview.error.value" class="mb-4" />
  <div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
    <StatCard label="Projects" :value="overview.data.value?.projects" :loading="overview.isPending.value" />
    <StatCard label="Applications" :value="overview.data.value?.applications" :loading="overview.isPending.value" />
    <StatCard label="Logs (24h)" :value="overview.data.value ? formatCompact(overview.data.value.logs24hTotal) : null" :loading="overview.isPending.value" />
    <StatCard
      label="Errors (24h)"
      :value="overview.data.value ? formatCompact(errors24h) : null"
      :loading="overview.isPending.value"
      :tone="errors24h > 0 ? 'danger' : 'default'"
      hint="ERROR + FATAL log events"
    />
  </div>

  <div class="mt-6 grid gap-6 lg:grid-cols-3">
    <section class="rounded-xl border bg-card p-4 lg:col-span-2">
      <div class="mb-3 flex items-center justify-between">
        <h2 class="text-sm font-semibold">Projects</h2>
        <RouterLink to="/projects" class="text-xs text-muted-foreground hover:text-foreground">Manage</RouterLink>
      </div>
      <EmptyState
        v-if="projects.data.value && projects.data.value.data.length === 0"
        title="No projects yet"
        description="Create a project, add an ingestion key and start sending telemetry."
      >
        <Button as-child size="sm"><RouterLink to="/projects">Create a project</RouterLink></Button>
      </EmptyState>
      <ul v-else class="divide-y">
        <li v-for="p in projects.data.value?.data ?? []" :key="p.id">
          <RouterLink :to="`/projects/${p.id}`" class="flex items-center justify-between py-2.5 text-sm hover:text-primary">
            <span class="font-medium">{{ p.name }}</span>
            <ArrowRight class="size-4 text-muted-foreground" />
          </RouterLink>
        </li>
      </ul>
    </section>
    <section class="rounded-xl border bg-card p-4">
      <h2 class="mb-3 text-sm font-semibold">Log volume by severity (24h)</h2>
      <ul class="space-y-2">
        <li v-for="s in severities" :key="s" class="flex items-center justify-between text-sm">
          <SeverityBadge :severity="s" />
          <span class="tabular-nums text-muted-foreground">{{ formatCompact(overview.data.value?.logs24h[s] ?? 0) }}</span>
        </li>
      </ul>
      <p class="mt-4 text-xs text-muted-foreground">
        Active ingestion keys: <span class="font-medium text-foreground">{{ overview.data.value?.activeIngestionKeys ?? '—' }}</span>
      </p>
    </section>
  </div>
</template>
