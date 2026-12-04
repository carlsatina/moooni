<script setup lang="ts">
import { formatDateTime } from '@/lib/format';
/** Recent check results as bars (oldest left); empty slots pad to `slots`. */
const props = withDefaults(defineProps<{ checks: { ts: string; ok: boolean; latencyMs: number; error: string | null }[]; slots?: number }>(), { slots: 30 });
const pad = () => Math.max(0, props.slots - props.checks.length);
</script>

<template>
  <div class="flex h-6 items-stretch gap-px" role="img" :aria-label="`${checks.filter((c) => !c.ok).length} failed of the last ${checks.length} checks`">
    <span v-for="i in pad()" :key="`p${i}`" class="w-1.5 rounded-sm bg-muted" />
    <span
      v-for="c in checks"
      :key="c.ts"
      class="w-1.5 rounded-sm"
      :class="c.ok ? 'bg-emerald-500/80' : 'bg-red-500'"
      :title="`${formatDateTime(c.ts)} — ${c.ok ? `${c.latencyMs} ms` : c.error}`"
    />
  </div>
</template>
