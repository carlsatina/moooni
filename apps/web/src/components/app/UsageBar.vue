<script setup lang="ts">
/** Horizontal usage bar (0–100 %), amber from 80 %, red from 90 %. */
import { computed } from 'vue';
const props = defineProps<{ value: number | null | undefined; label?: string }>();
const pct = computed(() => Math.max(0, Math.min(100, props.value ?? 0)));
const tone = computed(() => (pct.value >= 90 ? 'bg-red-500' : pct.value >= 80 ? 'bg-amber-500' : 'bg-primary'));
</script>

<template>
  <div class="flex items-center gap-2">
    <div
      class="h-1.5 w-full min-w-12 overflow-hidden rounded-full bg-muted"
      role="meter"
      :aria-valuenow="value ?? undefined"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-label="label"
    >
      <div class="h-full rounded-full" :class="tone" :style="{ width: `${pct}%` }" />
    </div>
    <span class="w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{{ value === null || value === undefined ? '—' : `${Math.round(value)}%` }}</span>
  </div>
</template>
