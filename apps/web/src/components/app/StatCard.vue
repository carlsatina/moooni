<script setup lang="ts">
import { Skeleton } from '@/components/ui/skeleton';
defineProps<{ label: string; value?: string | number | null; hint?: string; loading?: boolean; tone?: 'default' | 'danger' | 'warning' | 'success' }>();
</script>

<template>
  <div class="rounded-xl border bg-card p-4">
    <div class="text-xs font-medium uppercase tracking-wide text-muted-foreground">{{ label }}</div>
    <Skeleton v-if="loading" class="mt-2 h-7 w-20" />
    <div
      v-else
      class="mt-1.5 text-2xl font-semibold tabular-nums"
      :class="{ 'text-destructive': tone === 'danger', 'text-warning': tone === 'warning', 'text-success': tone === 'success' }"
    >
      {{ value ?? '—' }}
    </div>
    <div v-if="hint" class="mt-1 text-xs text-muted-foreground">{{ hint }}</div>
  </div>
</template>
