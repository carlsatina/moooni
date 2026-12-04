<script setup lang="ts">
const props = defineProps<{ status: string }>();
const STYLE: Record<string, string> = {
  OPEN: 'bg-red-500/15 text-red-700 dark:text-red-300',
  ACKNOWLEDGED: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  INVESTIGATING: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  RESOLVED: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
};
const label = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();
</script>

<template>
  <span class="rounded px-1.5 py-0.5 text-xs font-medium" :class="STYLE[props.status] ?? 'bg-muted'">{{ label(props.status) }}</span>
</template>
