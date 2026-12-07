<script setup lang="ts">
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { PERF_RANGES, type PerfKind, type PerfRange } from '@/composables/usePerfFilters';

const range = defineModel<PerfRange>('range', { required: true });
const kind = defineModel<PerfKind>('kind', { required: true });
const application = defineModel<string>('application', { default: 'all' });
const environment = defineModel<string>('environment', { required: true });
/** The application filter shows once the project has applications. */
defineProps<{ hideKind?: boolean; applications?: { id: string; name: string }[] }>();
const LABELS: Record<PerfRange, string> = { '1h': 'Last hour', '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days' };
</script>

<template>
  <Select v-model="range">
    <SelectTrigger class="w-40" aria-label="Time range"><SelectValue /></SelectTrigger>
    <SelectContent><SelectItem v-for="r in Object.keys(PERF_RANGES) as PerfRange[]" :key="r" :value="r">{{ LABELS[r] }}</SelectItem></SelectContent>
  </Select>
  <Select v-if="applications?.length || application !== 'all'" v-model="application">
    <SelectTrigger class="w-48" aria-label="Application"><SelectValue /></SelectTrigger>
    <SelectContent>
      <SelectItem value="all">All applications</SelectItem>
      <SelectItem v-for="a in applications ?? []" :key="a.id" :value="a.id">{{ a.name }}</SelectItem>
      <SelectItem value="none">No application</SelectItem>
    </SelectContent>
  </Select>
  <Select v-if="!hideKind" v-model="kind">
    <SelectTrigger class="w-36" aria-label="Kind"><SelectValue /></SelectTrigger>
    <SelectContent>
      <SelectItem value="all">All</SelectItem>
      <SelectItem value="backend">Backend</SelectItem>
      <SelectItem value="frontend">Frontend</SelectItem>
    </SelectContent>
  </Select>
  <Input v-model.lazy="environment" class="w-40" placeholder="Environment" aria-label="Environment" />
</template>
