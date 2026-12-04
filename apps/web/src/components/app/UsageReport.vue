<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { Download } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { formatNumber } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import MonthSelect from '@/components/app/MonthSelect.vue';
import { Button } from '@/components/ui/button';

/** One month of the organization's usage by project and event type, with a CSV download (ADR 0032). */
const props = defineProps<{ orgId: string }>();
const month = ref(new Date().toISOString().slice(0, 7));
const q = useQuery({
  queryKey: ['usage-report', () => props.orgId, month],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/usage/report', { params: { path: { orgId: props.orgId }, query: { month: month.value } } })),
});
const r = computed(() => q.data.value?.data);
const types = computed(() => Object.entries(r.value?.byEventType ?? {}).sort((a, b) => b[1] - a[1]).map(([t]) => t));
const csvUrl = computed(() => `/api/v1/organizations/${props.orgId}/usage/report.csv?month=${month.value}`);
</script>

<template>
  <div class="mt-6 border-t pt-4">
    <div class="flex flex-wrap items-center gap-2">
      <h3 class="mr-auto text-sm font-medium">Monthly report</h3>
      <MonthSelect v-model="month" label="Report month" />
      <Button as="a" variant="outline" size="sm" :href="csvUrl" download><Download class="size-4" /> CSV</Button>
    </div>
    <ErrorState v-if="q.error.value" :error="q.error.value" class="mt-3" />
    <div v-else-if="r" class="mt-3 overflow-x-auto">
      <table class="w-full text-sm" aria-label="Usage by project">
        <thead class="text-left text-xs text-muted-foreground">
          <tr>
            <th class="py-1 pr-3 font-medium">Project</th>
            <th v-for="t in types" :key="t" class="py-1 pr-3 text-right font-medium">{{ t }}</th>
            <th class="py-1 text-right font-medium">Total</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in r.projects" :key="p.projectId" class="border-t">
            <td class="py-1.5 pr-3">{{ p.projectName ?? 'Deleted project' }}</td>
            <td v-for="t in types" :key="t" class="py-1.5 pr-3 text-right tabular-nums">{{ formatNumber(p.byEventType[t] ?? 0) }}</td>
            <td class="py-1.5 text-right font-medium tabular-nums">{{ formatNumber(p.events) }}</td>
          </tr>
          <tr v-if="!r.projects.length"><td :colspan="types.length + 2" class="py-3 text-muted-foreground">No events accepted in {{ r.month }}.</td></tr>
        </tbody>
        <tfoot v-if="r.projects.length" class="border-t font-medium">
          <tr>
            <td class="py-1.5 pr-3">Total</td>
            <td v-for="t in types" :key="t" class="py-1.5 pr-3 text-right tabular-nums">{{ formatNumber(r.byEventType[t] ?? 0) }}</td>
            <td class="py-1.5 text-right tabular-nums">{{ formatNumber(r.events) }}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  </div>
</template>
