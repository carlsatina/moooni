<script setup lang="ts">
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

/** The current and the previous 11 UTC months. */
const model = defineModel<string>({ required: true });
defineProps<{ label: string }>();
const now = new Date();
const months = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
</script>

<template>
  <Select v-model="model">
    <SelectTrigger class="w-36" :aria-label="label"><SelectValue /></SelectTrigger>
    <SelectContent>
      <SelectItem v-for="(m, i) in months" :key="m" :value="m">{{ m }}{{ i === 0 ? ' (so far)' : '' }}</SelectItem>
    </SelectContent>
  </Select>
</template>
