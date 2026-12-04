<script setup lang="ts">
const props = defineProps<{ severity: string }>();
const STYLE: Record<string, string> = {
  critical: 'bg-red-600 text-white',
  warning: 'bg-amber-500/20 text-amber-800 dark:text-amber-300',
  info: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
};
</script>

<template>
  <span class="inline-flex w-16 justify-center rounded px-1.5 py-0.5 text-[11px] font-semibold uppercase" :class="STYLE[props.severity] ?? 'bg-muted'">{{ props.severity }}</span>
</template>
