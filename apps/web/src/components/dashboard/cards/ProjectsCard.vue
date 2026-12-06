<script setup lang="ts">
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink } from 'vue-router';
import { ArrowRight } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import ErrorState from '@/components/app/ErrorState.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

const props = defineProps<{ orgId: string }>();
const projects = useQuery({
  queryKey: ['projects', computed(() => props.orgId)],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId: props.orgId } } })),
});
</script>

<template>
  <ErrorState v-if="projects.error.value" :error="projects.error.value" />
  <Skeleton v-else-if="projects.isPending.value" class="h-24 w-full" />
  <EmptyState v-else-if="!projects.data.value?.data.length" title="No projects yet" description="Create a project, add an ingestion key and start sending telemetry.">
    <Button as-child size="sm"><RouterLink to="/projects">Create a project</RouterLink></Button>
  </EmptyState>
  <ul v-else class="divide-y">
    <li v-for="p in projects.data.value.data" :key="p.id">
      <RouterLink :to="`/projects/${p.id}`" class="flex items-center justify-between py-2.5 text-sm hover:text-primary">
        <span class="font-medium">{{ p.name }}</span>
        <ArrowRight class="size-4 text-muted-foreground" />
      </RouterLink>
    </li>
  </ul>
</template>
