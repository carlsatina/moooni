<script setup lang="ts">
import { computed, defineAsyncComponent, ref, type Component } from 'vue';
import { RouterLink } from 'vue-router';
import { ArrowLeft, ArrowRight, GripVertical, Settings2, X } from '@lucide/vue';
import type { DashboardCard, Project } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { CARDS, PERIOD_LABEL, SIZE_CLASS, periodOf, type CardType } from './catalog';

const props = defineProps<{
  card: DashboardCard;
  orgId: string;
  projects: Project[] | undefined;
  editing: boolean;
  first: boolean;
  last: boolean;
}>();
const emit = defineEmits<{ move: [delta: -1 | 1]; remove: []; configure: []; dropCard: [draggedId: string] }>();

// Drag and drop (ADR 0039 §4): the dragged card's id travels in a custom type, so other drags are ignored.
const DRAG_TYPE = 'application/x-moooni-card';
const dropTarget = ref(false);
function onDragStart(e: DragEvent) {
  e.dataTransfer?.setData(DRAG_TYPE, props.card.id);
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
}
function onDragOver(e: DragEvent) {
  if (!props.editing || !e.dataTransfer?.types.includes(DRAG_TYPE)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  dropTarget.value = true;
}
function onDrop(e: DragEvent) {
  dropTarget.value = false;
  const id = e.dataTransfer?.getData(DRAG_TYPE);
  if (!props.editing || !id) return;
  e.preventDefault();
  if (id !== props.card.id) emit('dropCard', id);
}

const bodies = new Map<CardType, Component>();
const bodyOf = (t: CardType) => {
  if (!bodies.has(t)) bodies.set(t, defineAsyncComponent(CARDS[t].load));
  return bodies.get(t)!;
};

const info = computed(() => CARDS[props.card.type]);
/** The project a project card shows: its own, or the first visible one. `missing` when it is no longer visible. */
const project = computed(() => {
  if (info.value.scope !== 'project' || !props.projects) return null;
  if (props.card.projectId) return props.projects.find((p) => p.id === props.card.projectId) ?? 'missing';
  return props.projects[0] ?? 'none';
});
const period = computed(() => periodOf(props.card));
const subtitle = computed(() =>
  [typeof project.value === 'object' && project.value ? project.value.name : null, period.value ? PERIOD_LABEL[period.value] : null].filter(Boolean).join(' · '),
);
const link = computed(() =>
  typeof project.value === 'object' && project.value ? { path: info.value.link, query: { project: project.value.id } } : { path: info.value.link },
);
</script>

<template>
  <section
    class="@container flex min-w-0 flex-col rounded-xl border bg-card p-4"
    :class="[SIZE_CLASS[card.size], editing ? 'border-dashed border-primary/50' : '', dropTarget ? 'ring-2 ring-primary' : '']"
    :draggable="editing"
    @dragstart="onDragStart"
    @dragover="onDragOver"
    @dragleave="dropTarget = false"
    @drop="onDrop"
    @dragend="dropTarget = false"
    :aria-label="card.title || info.label"
    data-testid="dashboard-card"
  >
    <header class="mb-3 flex items-start justify-between gap-2">
      <div class="min-w-0">
        <h2 class="flex items-center gap-1.5 truncate text-sm font-semibold">
          <GripVertical v-if="editing" class="size-4 shrink-0 cursor-grab text-muted-foreground" aria-hidden="true" />
          <component :is="info.icon" class="size-4 shrink-0 text-muted-foreground" />
          {{ card.title || info.label }}
        </h2>
        <p v-if="subtitle" class="truncate text-xs text-muted-foreground">{{ subtitle }}</p>
      </div>
      <div v-if="editing" class="flex shrink-0 items-center gap-0.5">
        <Button variant="ghost" size="icon" class="size-7" :disabled="first" :aria-label="`Move ${card.title || info.label} earlier`" @click="$emit('move', -1)">
          <ArrowLeft class="size-4" />
        </Button>
        <Button variant="ghost" size="icon" class="size-7" :disabled="last" :aria-label="`Move ${card.title || info.label} later`" @click="$emit('move', 1)">
          <ArrowRight class="size-4" />
        </Button>
        <Button variant="ghost" size="icon" class="size-7" :aria-label="`Configure ${card.title || info.label}`" @click="$emit('configure')">
          <Settings2 class="size-4" />
        </Button>
        <Button variant="ghost" size="icon" class="size-7 text-destructive" :aria-label="`Remove ${card.title || info.label}`" @click="$emit('remove')">
          <X class="size-4" />
        </Button>
      </div>
      <RouterLink v-else :to="link" class="shrink-0 text-xs text-muted-foreground hover:text-foreground">Open</RouterLink>
    </header>

    <div class="min-h-0 flex-1">
      <p v-if="project === 'missing'" class="py-6 text-center text-sm text-muted-foreground">
        This card's project is no longer available. Customize the overview to pick another one.
      </p>
      <p v-else-if="project === 'none'" class="py-6 text-center text-sm text-muted-foreground">
        No projects yet. <RouterLink to="/projects" class="text-primary hover:underline">Create a project</RouterLink> to fill this card.
      </p>
      <component :is="bodyOf(card.type)" v-else-if="info.scope === 'org'" :org-id="orgId" :card="card" />
      <component :is="bodyOf(card.type)" v-else-if="project" :key="project.id" :project-id="project.id" :card="card" />
    </div>
  </section>
</template>
