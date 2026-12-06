<script setup lang="ts">
import { computed, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { Check, ChevronsUpDown, FolderKanban, Settings2 } from '@lucide/vue';
import { useAuth } from '@/stores/auth';
import { selectProject, useProjectSelection } from '@/composables/useProjectSelection';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

/**
 * Project picker in the top bar for project-scoped pages. Picking a project changes it for every such page (their
 * queries are keyed by project, so they reload); the URL keeps `?project=` so a view can still be shared.
 */
const auth = useAuth();
const route = useRoute();
const router = useRouter();
const orgId = computed(() => auth.currentOrg!.id);
const { projectId, projects } = useProjectSelection(orgId.value);
const list = computed(() => projects.data.value?.data ?? []);
const current = computed(() => list.value.find((p) => p.id === projectId.value) ?? null);

// A link to another project (?project=) while staying on the page.
watch(
  () => route.query.project,
  (q) => {
    if (typeof q === 'string') selectProject(orgId.value, q);
  },
);
// Keep the URL in step, so reloads and shared links show the same project.
watch(
  [projectId, () => route.path],
  ([id]) => {
    if (id && route.query.project !== id) router.replace({ query: { ...route.query, project: id } });
  },
  { immediate: true },
);
</script>

<template>
  <DropdownMenu v-if="list.length">
    <DropdownMenuTrigger
      class="group flex h-9 max-w-64 min-w-0 items-center gap-2 rounded-lg border bg-card px-2.5 text-sm shadow-xs transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      aria-label="Project"
      data-testid="project-switcher"
    >
      <span class="flex size-5 shrink-0 items-center justify-center rounded bg-primary/10 text-[11px] font-semibold text-primary" aria-hidden="true">
        {{ (current?.name ?? '?').slice(0, 1).toUpperCase() }}
      </span>
      <span class="truncate font-medium">{{ current?.name ?? 'Select a project' }}</span>
      <ChevronsUpDown class="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" class="max-h-80 w-64 overflow-y-auto">
      <DropdownMenuLabel class="text-xs font-medium text-muted-foreground">Projects</DropdownMenuLabel>
      <DropdownMenuItem v-for="p in list" :key="p.id" class="gap-2" @select="projectId = p.id">
        <FolderKanban class="size-4 text-muted-foreground" />
        <span class="truncate">{{ p.name }}</span>
        <Check v-if="p.id === projectId" class="ml-auto size-4 text-primary" />
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem as-child class="gap-2 text-muted-foreground">
        <RouterLink to="/projects"><Settings2 class="size-4" /> Manage projects</RouterLink>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
