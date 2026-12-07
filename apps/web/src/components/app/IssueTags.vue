<script setup lang="ts">
/** Most common values per key of an issue's events over the chosen period (GET /issues/{id}/tags). */
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { formatNumber, formatPercent } from '@/lib/format';
import { Skeleton } from '@/components/ui/skeleton';

/** `filters` are `key=value` strings; clicking a value toggles it (one value per key). */
const props = defineProps<{ issueId: string; period: '24h' | '7d' | '14d' | '30d'; periodLabel: string; filters: string[] }>();
const emit = defineEmits<{ toggle: [key: string, value: string] }>();

const tags = useQuery({
  queryKey: ['issue-tags', () => props.issueId, () => props.period, () => props.filters],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/issues/{issueId}/tags', {
        params: { path: { issueId: props.issueId }, query: { period: props.period, ...(props.filters.length ? { tag: props.filters } : {}) } },
      }),
    ),
  placeholderData: (p) => p,
});
const active = (key: string, value: string) => props.filters.includes(`${key}=${value}`);

const LABELS: Record<string, string> = {
  environment: 'Environment', release: 'Release', browser: 'Browser', os: 'OS', device: 'Device', url: 'URL', service: 'Service', host: 'Host',
};
const list = computed(() =>
  (tags.data.value?.data ?? []).map((t) => {
    const shown = t.values.reduce((a, v) => a + v.count, 0);
    return {
      ...t,
      label: LABELS[t.key] ?? t.key.replace(/^tag:/, ''),
      custom: t.key.startsWith('tag:'),
      values: t.values.map((v) => ({ ...v, share: t.total ? v.count / t.total : 0 })),
      other: t.total - shown,
    };
  }),
);
</script>

<template>
  <section class="rounded-xl border bg-card p-4 text-sm" data-testid="issue-tags">
    <h2 class="mb-1 font-medium">Tags <span class="text-xs font-normal text-muted-foreground">· {{ periodLabel }}</span></h2>
    <p class="mb-3 text-xs text-muted-foreground">Click a value to show only those events.</p>
    <div v-if="tags.isPending.value" class="space-y-2"><Skeleton class="h-4 w-full" /><Skeleton class="h-4 w-2/3" /></div>
    <p v-else-if="!list.length" class="text-xs text-muted-foreground">No events in this period{{ filters.length ? ' match the filters' : '' }}.</p>
    <div v-else class="space-y-4">
      <div v-for="t in list" :key="t.key">
        <div class="mb-1 flex items-baseline justify-between gap-2 text-xs">
          <span class="font-medium" :class="t.custom ? 'font-mono' : ''">{{ t.label }}</span>
          <span class="text-muted-foreground tabular-nums" :title="`${formatNumber(t.total)} events with a value`">{{ formatNumber(t.total) }}</span>
        </div>
        <ul class="space-y-1">
          <li v-for="v in t.values" :key="v.value">
            <button
              type="button"
              class="relative w-full overflow-hidden rounded px-2 py-0.5 text-left text-xs hover:ring-1 hover:ring-primary/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              :class="active(t.key, v.value) ? 'ring-1 ring-primary' : ''"
              :aria-pressed="active(t.key, v.value)"
              :title="`${active(t.key, v.value) ? 'Remove filter' : 'Show only events with'} ${t.label} ${v.value} · ${formatNumber(v.count)} (${formatPercent(v.share)})`"
              @click="emit('toggle', t.key, v.value)"
            >
              <span class="absolute inset-y-0 left-0" :class="active(t.key, v.value) ? 'bg-primary/25' : 'bg-primary/10'" :style="{ width: `${Math.max(v.share * 100, 1)}%` }" />
              <span class="relative flex justify-between gap-2">
                <span class="truncate" :class="t.key === 'url' || t.key === 'release' || t.custom ? 'font-mono' : ''">{{ v.value }}</span>
                <span class="shrink-0 tabular-nums text-muted-foreground">{{ formatPercent(v.share, 0) }}</span>
              </span>
            </button>
          </li>
          <li v-if="t.other > 0" class="px-2 text-xs text-muted-foreground">Other: {{ formatPercent(t.other / t.total, 0) }}</li>
        </ul>
      </div>
    </div>
  </section>
</template>
