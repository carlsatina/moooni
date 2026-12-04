<script setup lang="ts">
import { computed } from 'vue';
const props = defineProps<{ status: string; maintenance?: boolean; withLabel?: boolean }>();
const s = computed(() => (props.maintenance && props.status !== 'paused' ? 'maintenance' : props.status));
const STYLE: Record<string, { dot: string; label: string }> = {
  up: { dot: 'bg-emerald-500', label: 'Up' },
  down: { dot: 'bg-red-500', label: 'Down' },
  pending: { dot: 'bg-amber-500', label: 'Failing' },
  paused: { dot: 'bg-zinc-400', label: 'Paused' },
  unknown: { dot: 'bg-zinc-300 dark:bg-zinc-600', label: 'Waiting' },
  maintenance: { dot: 'bg-sky-500', label: 'Maintenance' },
};
const st = computed(() => STYLE[s.value] ?? STYLE.unknown!);
</script>

<template>
  <span class="inline-flex items-center gap-1.5" :title="st.label">
    <span class="relative inline-flex size-2.5">
      <span v-if="s === 'down'" class="absolute inline-flex size-full animate-ping rounded-full bg-red-400 opacity-60" />
      <span class="relative inline-flex size-2.5 rounded-full" :class="st.dot" />
    </span>
    <span v-if="withLabel" class="text-sm">{{ st.label }}</span>
  </span>
</template>
