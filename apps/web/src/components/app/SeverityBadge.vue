<script setup lang="ts">
const props = defineProps<{ severity: string }>();
const styles: Record<string, string> = {
  TRACE: 'bg-muted text-muted-foreground',
  DEBUG: 'bg-muted text-muted-foreground',
  INFO: 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
  WARN: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  ERROR: 'bg-red-500/10 text-red-700 dark:text-red-300',
  FATAL: 'bg-red-600 text-white',
};
</script>

<template>
  <span class="inline-flex w-14 justify-center rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold" :class="styles[props.severity]">
    {{ props.severity }}
  </span>
</template>
