<script setup lang="ts">
/**
 * A picture for a session, generated from its id (a symmetric 5×5 pattern in a colour of its own), so visits are easy
 * to tell apart in a list. It says nothing about the visitor: the id is random per browser tab.
 */
import { computed } from 'vue';

const props = withDefaults(defineProps<{ id: string; size?: number }>(), { size: 32 });

const shape = computed(() => {
  // FNV-1a, then an xorshift stream for the cells.
  let h = 0x811c9dc5;
  for (const ch of props.id) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  const hue = h % 360;
  let x = h || 1;
  const next = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
  const cells: [number, number][] = [];
  for (let row = 0; row < 5; row++)
    for (let col = 0; col < 3; col++)
      if (next() < 0.5) {
        cells.push([col, row]);
        if (col < 2) cells.push([4 - col, row]);
      }
  return { hue, cells };
});
</script>

<template>
  <svg :width="size" :height="size" viewBox="0 0 7 7" class="shrink-0 rounded-full" aria-hidden="true">
    <rect width="7" height="7" :fill="`hsl(${shape.hue} 70% 92%)`" />
    <rect v-for="([cx, cy], i) in shape.cells" :key="i" :x="cx + 1" :y="cy + 1" width="1" height="1" :fill="`hsl(${shape.hue} 55% 45%)`" />
  </svg>
</template>
