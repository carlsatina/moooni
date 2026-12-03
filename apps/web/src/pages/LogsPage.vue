<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useInfiniteQuery, useQuery } from '@tanstack/vue-query';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { refDebounced } from '@vueuse/core';
import { RefreshCw, ScrollText, Search, X } from '@lucide/vue';
import { api, unwrap, type LogItem } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime, formatNumber, formatTime } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import SeverityBadge from '@/components/app/SeverityBadge.vue';
import EChart from '@/components/app/EChart.vue';
import CopyButton from '@/components/app/CopyButton.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const auth = useAuth();
const route = useRoute();
const router = useRouter();
const orgId = auth.currentOrg!.id;

const RANGES = { '15m': 15, '1h': 60, '6h': 360, '24h': 1440, '7d': 10080 } as const;
type RangeKey = keyof typeof RANGES;
const SEVERITIES = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const;
const SEV_COLORS: Record<string, string> = { TRACE: '#a1a1aa', DEBUG: '#71717a', INFO: '#38bdf8', WARN: '#f59e0b', ERROR: '#ef4444', FATAL: '#991b1b' };

const qs = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '');
const projectId = ref(qs('project'));
const range = ref<RangeKey>((qs('range') as RangeKey) in RANGES ? (qs('range') as RangeKey) : '1h');
const minSeverity = ref(qs('severity') || 'all');
const service = ref(qs('service') || 'all');
const search = ref(qs('q'));
const traceId = ref(qs('trace'));
const searchDebounced = refDebounced(search, 350);
const traceDebounced = refDebounced(traceId, 350);
const live = ref(false);
const anchor = ref(Date.now());
const selected = ref<LogItem | null>(null);

const projects = useQuery({
  queryKey: ['projects', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId } } })),
});
watch(
  () => projects.data.value,
  (d) => {
    if (d && !d.data.some((p) => p.id === projectId.value)) projectId.value = d.data[0]?.id ?? '';
  },
  { immediate: true },
);

// Keep filters in the URL so views can be shared and survive reloads.
watch([projectId, range, minSeverity, service, searchDebounced, traceDebounced], () => {
  anchor.value = Date.now();
  selected.value = null;
  router.replace({
    query: {
      ...(projectId.value ? { project: projectId.value } : {}),
      range: range.value,
      ...(minSeverity.value !== 'all' ? { severity: minSeverity.value } : {}),
      ...(service.value !== 'all' ? { service: service.value } : {}),
      ...(searchDebounced.value ? { q: searchDebounced.value } : {}),
      ...(traceDebounced.value ? { trace: traceDebounced.value } : {}),
    },
  });
});

const filters = computed(() => {
  const to = new Date(anchor.value);
  const from = new Date(anchor.value - RANGES[range.value] * 60_000);
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    ...(minSeverity.value !== 'all' ? { minSeverity: minSeverity.value as (typeof SEVERITIES)[number] } : {}),
    ...(service.value !== 'all' ? { service: [service.value] } : {}),
    ...(searchDebounced.value.trim() ? { q: searchDebounced.value.trim() } : {}),
    ...(traceDebounced.value.trim() ? { traceId: traceDebounced.value.trim() } : {}),
  };
});

const enabled = computed(() => !!projectId.value);
const logs = useInfiniteQuery({
  queryKey: ['logs', projectId, filters],
  queryFn: ({ pageParam, signal }) =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/logs', {
        params: { path: { projectId: projectId.value }, query: { ...filters.value, limit: 200, ...(pageParam ? { cursor: pageParam } : {}) } },
        signal,
      }),
    ),
  initialPageParam: '' as string,
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  enabled,
});
const histogram = useQuery({
  queryKey: ['logs-histogram', projectId, filters],
  queryFn: ({ signal }) =>
    unwrap(api.GET('/api/v1/projects/{projectId}/logs/histogram', { params: { path: { projectId: projectId.value }, query: { ...filters.value, buckets: 60 } }, signal })),
  enabled,
});
const services = useQuery({
  queryKey: ['logs-services', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/logs/services', { params: { path: { projectId: projectId.value } } })),
  enabled,
});

// Live mode: move the window forward every 5s (paused automatically while the tab is hidden).
let timer: ReturnType<typeof setInterval> | null = null;
watch(live, (on) => {
  if (timer) clearInterval(timer);
  timer = on ? setInterval(() => !document.hidden && (anchor.value = Date.now()), 5000) : null;
});

const rows = computed(() => logs.data.value?.pages.flatMap((p) => p.data) ?? []);
const total = computed(() =>
  (histogram.data.value?.data ?? []).reduce((sum, b) => sum + Object.values(b.counts).reduce((a, n) => a + n, 0), 0),
);

const chartOption = computed(() => {
  const buckets = histogram.data.value?.data ?? [];
  return {
    legend: { show: false },
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    xAxis: { type: 'time', min: filters.value.from, max: filters.value.to },
    series: SEVERITIES.map((s) => ({
      name: s,
      type: 'bar',
      stack: 'sev',
      barMaxWidth: 14,
      itemStyle: { color: SEV_COLORS[s] },
      data: buckets.filter((b) => b.counts[s]).map((b) => [b.ts, b.counts[s]]),
    })),
  };
});

const scroller = ref<HTMLElement | null>(null);
const virtualizer = useVirtualizer(
  computed(() => ({
    count: rows.value.length,
    getScrollElement: () => scroller.value,
    estimateSize: () => 34,
    overscan: 20,
  })),
);
const virtualRows = computed(() => virtualizer.value.getVirtualItems());
watch(virtualRows, (items) => {
  const last = items[items.length - 1];
  if (last && last.index >= rows.value.length - 30 && logs.hasNextPage.value && !logs.isFetchingNextPage.value) logs.fetchNextPage();
});

function refresh() {
  anchor.value = Date.now();
}
function filterTrace(id: string) {
  traceId.value = id;
}
</script>

<template>
  <PageHeader title="Logs" description="Structured logs from your applications and services." />

  <EmptyState v-if="projects.data.value && projects.data.value.data.length === 0" :icon="ScrollText" title="No projects" description="Create a project and an ingestion key to start sending logs." />
  <template v-else>
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <Select v-model="projectId">
        <SelectTrigger class="w-48" aria-label="Project"><SelectValue placeholder="Project" /></SelectTrigger>
        <SelectContent><SelectItem v-for="p in projects.data.value?.data ?? []" :key="p.id" :value="p.id">{{ p.name }}</SelectItem></SelectContent>
      </Select>
      <Select v-model="range">
        <SelectTrigger class="w-28" aria-label="Time range"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem v-for="(_, k) in RANGES" :key="k" :value="k">Last {{ k }}</SelectItem></SelectContent>
      </Select>
      <Select v-model="minSeverity">
        <SelectTrigger class="w-36" aria-label="Minimum severity"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All severities</SelectItem>
          <SelectItem v-for="s in SEVERITIES" :key="s" :value="s">≥ {{ s }}</SelectItem>
        </SelectContent>
      </Select>
      <Select v-model="service">
        <SelectTrigger class="w-40" aria-label="Service"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All services</SelectItem>
          <SelectItem v-for="s in services.data.value?.data ?? []" :key="s" :value="s">{{ s }}</SelectItem>
        </SelectContent>
      </Select>
      <div class="relative min-w-56 flex-1">
        <Search class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input v-model="search" class="pl-8" placeholder="Search words in messages…" aria-label="Search" />
      </div>
      <div class="relative w-56">
        <Input v-model="traceId" placeholder="Trace ID" class="font-mono text-xs" aria-label="Trace ID" />
        <button v-if="traceId" class="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground" aria-label="Clear trace filter" @click="traceId = ''">
          <X class="size-3.5" />
        </button>
      </div>
      <div class="flex items-center gap-2 px-1">
        <Checkbox id="live" v-model="live" />
        <Label for="live" class="text-sm font-normal">Live</Label>
      </div>
      <Button variant="outline" size="icon" aria-label="Refresh" @click="refresh"><RefreshCw class="size-4" :class="{ 'animate-spin': logs.isFetching.value }" /></Button>
    </div>

    <div class="mb-3 rounded-xl border bg-card px-3 pt-2">
      <div class="flex items-center justify-between text-xs text-muted-foreground">
        <span>{{ formatNumber(total) }} events</span>
        <span v-if="histogram.data.value">{{ histogram.data.value.bucketSeconds }}s buckets</span>
      </div>
      <EChart :option="chartOption" height="120px" />
    </div>

    <ErrorState v-if="logs.error.value" :error="logs.error.value" class="mb-3" />

    <div class="grid gap-3" :class="selected ? 'lg:grid-cols-[1fr_380px]' : ''">
      <div class="overflow-hidden rounded-xl border bg-card">
        <div ref="scroller" class="h-[calc(100dvh-22rem)] min-h-80 overflow-auto font-mono text-xs">
          <div v-if="logs.isPending.value && enabled" class="p-6 text-center text-muted-foreground">Loading…</div>
          <div v-else-if="rows.length === 0" class="p-10 text-center font-sans text-sm text-muted-foreground">No logs match these filters in this time range.</div>
          <div v-else :style="{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }">
            <button
              v-for="v in virtualRows"
              :key="rows[v.index]!.eventId"
              class="absolute left-0 flex w-full items-center gap-3 border-b px-3 text-left hover:bg-accent/50"
              :class="{ 'bg-accent': selected?.eventId === rows[v.index]!.eventId }"
              :style="{ height: `${v.size}px`, transform: `translateY(${v.start}px)` }"
              @click="selected = rows[v.index]!"
            >
              <span class="w-24 shrink-0 text-muted-foreground">{{ formatTime(rows[v.index]!.ts) }}</span>
              <SeverityBadge :severity="rows[v.index]!.severity" />
              <span class="w-28 shrink-0 truncate text-muted-foreground">{{ rows[v.index]!.service ?? '—' }}</span>
              <span class="truncate">{{ rows[v.index]!.message }}</span>
            </button>
          </div>
          <div v-if="logs.isFetchingNextPage.value" class="p-2 text-center text-muted-foreground">Loading more…</div>
        </div>
      </div>

      <aside v-if="selected" class="h-fit rounded-xl border bg-card p-4 text-sm">
        <div class="mb-3 flex items-center justify-between">
          <SeverityBadge :severity="selected.severity" />
          <Button variant="ghost" size="icon" aria-label="Close details" @click="selected = null"><X class="size-4" /></Button>
        </div>
        <p class="whitespace-pre-wrap break-words font-mono text-xs">{{ selected.message }}</p>
        <dl class="mt-4 grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1.5 text-xs">
          <dt class="text-muted-foreground">Time</dt><dd>{{ formatDateTime(selected.ts) }}</dd>
          <template v-for="[k, v] in ([
            ['Service', selected.service], ['Environment', selected.environment], ['Release', selected.release],
            ['Host', selected.hostId], ['Container', selected.containerId], ['Request', selected.requestId],
            ['Session', selected.sessionId], ['Span', selected.spanId], ['Event ID', selected.eventId],
          ] as const)" :key="k">
            <template v-if="v"><dt class="text-muted-foreground">{{ k }}</dt><dd class="truncate font-mono">{{ v }}</dd></template>
          </template>
          <template v-if="selected.traceId">
            <dt class="text-muted-foreground">Trace</dt>
            <dd><button class="truncate font-mono text-primary hover:underline" @click="filterTrace(selected.traceId!)">{{ selected.traceId }}</button></dd>
          </template>
        </dl>
        <div v-if="Object.keys(selected.attributes).length" class="mt-4">
          <div class="mb-1 flex items-center justify-between text-xs font-medium">Attributes <CopyButton :text="JSON.stringify(selected.attributes, null, 2)" /></div>
          <pre class="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px]">{{ JSON.stringify(selected.attributes, null, 2) }}</pre>
        </div>
      </aside>
    </div>
  </template>
</template>
