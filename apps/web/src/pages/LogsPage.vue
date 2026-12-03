<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { useVirtualizer } from '@tanstack/vue-virtual';
import { refDebounced } from '@vueuse/core';
import { Bookmark, Download, RefreshCw, ScrollText, Search, Trash2, X } from '@lucide/vue';
import { api, errorMessage, unwrap, type LogItem } from '@/lib/api';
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

// Live tail: Server-Sent Events from the API; newest first, capped in memory.
const LIVE_MAX = 2000;
const liveRows = ref<LogItem[]>([]);
const liveState = ref<'off' | 'connecting' | 'open' | 'error'>('off');
let source: EventSource | null = null;
function stopLive() {
  source?.close();
  source = null;
  liveState.value = 'off';
}
function startLive() {
  stopLive();
  if (!projectId.value) return;
  const { from: _f, to: _t, ...f } = filters.value;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) for (const x of Array.isArray(v) ? v : [v]) params.append(k, String(x));
  liveRows.value = [];
  liveState.value = 'connecting';
  source = new EventSource(`/api/v1/projects/${projectId.value}/logs/stream?${params}`);
  source.onopen = () => (liveState.value = 'open');
  source.addEventListener('logs', (e) => {
    const items = JSON.parse((e as MessageEvent).data) as LogItem[];
    liveRows.value = [...items.reverse(), ...liveRows.value].slice(0, LIVE_MAX);
  });
  source.addEventListener('end', () => startLive());
  source.onerror = () => (liveState.value = source?.readyState === EventSource.CLOSED ? 'error' : 'connecting');
}
watch([live, projectId, filters], () => (live.value ? startLive() : stopLive()));
onBeforeUnmount(stopLive);

const rows = computed(() => (live.value ? liveRows.value : (logs.data.value?.pages.flatMap((p) => p.data) ?? [])));

// Export: a plain link (GET, cookie-authenticated) to a streamed download of the current search.
function exportUrl(format: 'ndjson' | 'csv') {
  const params = new URLSearchParams({ format });
  for (const [k, v] of Object.entries(filters.value)) for (const x of Array.isArray(v) ? v : [v]) params.append(k, String(x));
  return `/api/v1/projects/${projectId.value}/logs/export?${params}`;
}

// Saved searches
const qc = useQueryClient();
const saved = useQuery({
  queryKey: ['saved-queries', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/saved-queries', { params: { path: { projectId: projectId.value } } })),
  enabled: () => !!projectId.value,
});
const saveName = ref('');
const saveShared = ref(false);
const saveOpen = ref(false);
const saveError = ref('');
const saveQuery = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/projects/{projectId}/saved-queries', {
        params: { path: { projectId: projectId.value } },
        body: { name: saveName.value, shared: saveShared.value, query: Object.fromEntries(Object.entries(route.query).filter(([k, v]) => k !== 'project' && typeof v === 'string')) as Record<string, string> },
      }),
    ),
  onSuccess: () => {
    saveOpen.value = false;
    saveName.value = '';
    saveError.value = '';
    qc.invalidateQueries({ queryKey: ['saved-queries'] });
  },
  onError: (e) => (saveError.value = errorMessage(e)),
});
const deleteSaved = useMutation({
  mutationFn: (id: string) => unwrap(api.DELETE('/api/v1/saved-queries/{savedQueryId}', { params: { path: { savedQueryId: id } } })),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['saved-queries'] }),
});
function applySaved(id: unknown) {
  const q = saved.data.value?.data.find((x) => x.id === id)?.query as Record<string, string> | undefined;
  if (!q) return;
  range.value = (q.range as RangeKey) in RANGES ? (q.range as RangeKey) : '1h';
  minSeverity.value = q.severity || 'all';
  service.value = q.service || 'all';
  search.value = q.q ?? '';
  traceId.value = q.trace ?? '';
}
const selectedSaved = ref('');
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
        <Label for="live" class="text-sm font-normal">Live tail</Label>
        <span v-if="live" class="size-2 rounded-full" :class="{ 'bg-success': liveState === 'open', 'animate-pulse bg-amber-500': liveState === 'connecting', 'bg-destructive': liveState === 'error' }" :title="liveState" />
      </div>
      <Select v-model="selectedSaved" @update:model-value="applySaved">
        <SelectTrigger class="w-44" aria-label="Saved searches"><SelectValue placeholder="Saved searches" /></SelectTrigger>
        <SelectContent>
          <p v-if="!saved.data.value?.data.length" class="px-2 py-1.5 text-sm text-muted-foreground">None yet</p>
          <SelectItem v-for="q in saved.data.value?.data ?? []" :key="q.id" :value="q.id">{{ q.name }}<span v-if="q.shared" class="ml-1 text-xs text-muted-foreground">· shared</span></SelectItem>
        </SelectContent>
      </Select>
      <Button variant="outline" size="icon" aria-label="Save this search" @click="saveOpen = !saveOpen"><Bookmark class="size-4" /></Button>
      <a :href="exportUrl('ndjson')" class="inline-flex" download><Button variant="outline" size="icon" aria-label="Export NDJSON" title="Export (NDJSON)" as="span"><Download class="size-4" /></Button></a>
      <a :href="exportUrl('csv')" class="text-xs text-muted-foreground hover:text-foreground" download>CSV</a>
      <Button variant="outline" size="icon" aria-label="Refresh" @click="refresh"><RefreshCw class="size-4" :class="{ 'animate-spin': logs.isFetching.value }" /></Button>
    </div>

    <form v-if="saveOpen" class="mb-3 flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3" @submit.prevent="saveQuery.mutate()">
      <Input v-model="saveName" placeholder="Name this search" class="w-64" aria-label="Saved search name" required maxlength="100" />
      <div class="flex items-center gap-2"><Checkbox id="share" v-model="saveShared" /><Label for="share" class="text-sm font-normal">Share with the organization</Label></div>
      <Button type="submit" size="sm" :disabled="saveQuery.isPending.value">Save</Button>
      <template v-if="selectedSaved && saved.data.value?.data.find((q) => q.id === selectedSaved)?.mine">
        <Button type="button" variant="ghost" size="sm" @click="deleteSaved.mutate(selectedSaved); selectedSaved = ''"><Trash2 class="size-4" /> Delete selected</Button>
      </template>
      <p v-if="saveError" class="w-full text-sm text-destructive">{{ saveError }}</p>
    </form>

    <div v-if="!live" class="mb-3 rounded-xl border bg-card px-3 pt-2">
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
