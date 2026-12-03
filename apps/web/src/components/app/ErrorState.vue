<script setup lang="ts">
import { CircleAlert } from '@lucide/vue';
import { errorMessage } from '@/lib/api';
defineProps<{ error: unknown }>();
</script>

<template>
  <div class="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
    <CircleAlert class="mt-0.5 size-4 shrink-0" />
    <span>{{ errorMessage(error) }}</span>
  </div>
</template>
