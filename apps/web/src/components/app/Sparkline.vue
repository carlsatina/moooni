<script setup lang="ts">
/** Tiny inline SVG bar sparkline (no chart library: used in long lists). */
import { computed } from 'vue';
const props = defineProps<{ values: number[]; width?: number; height?: number; label?: string }>();
const w = computed(() => props.width ?? 96);
const h = computed(() => props.height ?? 24);
const bars = computed(() => {
  const max = Math.max(1, ...props.values);
  const bw = w.value / Math.max(1, props.values.length);
  return props.values.map((v, i) => ({ x: i * bw, w: Math.max(1, bw - 1), h: v ? Math.max(1.5, (v / max) * h.value) : 0 }));
});
</script>

<template>
  <svg :width="w" :height="h" :viewBox="`0 0 ${w} ${h}`" role="img" :aria-label="label ?? 'trend'" class="text-primary/70">
    <rect v-for="(b, i) in bars" :key="i" :x="b.x" :y="h - b.h" :width="b.w" :height="b.h" rx="0.5" fill="currentColor" />
  </svg>
</template>
