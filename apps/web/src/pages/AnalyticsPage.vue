<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { BarChart3, Plus, Trash2, X } from '@lucide/vue';
import { api, errorMessage, unwrap, type AnalyticsQuery, type SessionRow } from '@/lib/api';
import SessionsPanel from '@/components/analytics/SessionsPanel.vue';
import SessionDialog from '@/components/analytics/SessionDialog.vue';
import { useProjectSelection } from '@/composables/useProjectSelection';
import { useAuth } from '@/stores/auth';
import { formatDuration, formatNumber, formatPercent } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import BreakdownCard from '@/components/app/BreakdownCard.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const auth = useAuth();
const route = useRoute();
const router = useRouter();
const qc = useQueryClient();
const orgId = auth.currentOrg!.id;
const canManage = computed(() => auth.can('project:manage'));

const RANGES = { today: 'Today', '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', '12mo': 'Last 12 months' } as const;
type RangeKey = keyof typeof RANGES;
const FILTER_KEYS = ['path', 'referrer', 'utmSource', 'utmMedium', 'utmCampaign', 'country', 'browser', 'os', 'device', 'event'] as const;
type FilterKey = (typeof FILTER_KEYS)[number];
const FILTER_LABELS: Record<FilterKey, string> = {
  path: 'Page', referrer: 'Referrer', utmSource: 'Source', utmMedium: 'Medium', utmCampaign: 'Campaign',
  country: 'Country', browser: 'Browser', os: 'OS', device: 'Device', event: 'Event',
};

const qs = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '');
const applicationId = ref(qs('app') || 'all');
const range = ref<RangeKey>(qs('range') in RANGES ? (qs('range') as RangeKey) : '7d');
const filters = reactive<Partial<Record<FilterKey, string>>>(Object.fromEntries(FILTER_KEYS.filter((k) => qs(k)).map((k) => [k, qs(k)])));
const anchor = ref(Date.now());
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

const { projectId, projects } = useProjectSelection(orgId);
// Applications belong to one project: a new project starts with all of its applications.
watch(projectId, (_, before) => {
  if (before) applicationId.value = 'all';
});
const applications = useQuery({
  queryKey: ['applications', projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/applications', { params: { path: { projectId: projectId.value } } })),
  enabled: () => !!projectId.value,
});

watch([projectId, applicationId, range, filters], ([pid], [before]) => {
  anchor.value = Date.now();
  // An open session (?session=) stays open while the project list loads; another project closes it.
  const keepSession = typeof route.query.session === 'string' && (!before || before === pid);
  router.replace({
    query: {
      ...(keepSession ? { session: route.query.session as string } : {}),
      ...(projectId.value ? { project: projectId.value } : {}),
      ...(applicationId.value !== 'all' ? { app: applicationId.value } : {}),
      range: range.value,
      ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
    },
  });
});

function window_(): { from: Date; to: Date } {
  const now = new Date(anchor.value);
  const day = 86_400_000;
  switch (range.value) {
    case 'today': {
      const start = new Date(now);
      start.setHours(0, 0, 0, 0);
      return { from: start, to: now };
    }
    case '24h': return { from: new Date(now.getTime() - day), to: now };
    case '30d': return { from: new Date(now.getTime() - 30 * day), to: now };
    case '90d': return { from: new Date(now.getTime() - 90 * day), to: now };
    case '12mo': return { from: new Date(now.getTime() - 365 * day), to: now };
    default: return { from: new Date(now.getTime() - 7 * day), to: now };
  }
}

const query = computed<AnalyticsQuery>(() => {
  const w = window_();
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    ...(applicationId.value !== 'all' ? { applicationId: applicationId.value } : {}),
    ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
  };
});
const hourly = computed(() => range.value === 'today' || range.value === '24h');
// Overview and Sessions tabs (ADR 0042); sessions can be turned off per organization.
const sessionsOn = computed(() => auth.currentOrg?.analyticsSessions !== false);
const view = computed<'overview' | 'sessions'>(() => (route.path.startsWith('/analytics/sessions') && sessionsOn.value ? 'sessions' : 'overview'));
watch(
  () => route.path.startsWith('/analytics/sessions') && !sessionsOn.value,
  (off) => off && router.replace({ path: '/analytics', query: route.query }),
  { immediate: true },
);
const openSession = computed(() => (view.value === 'sessions' && typeof route.query.session === 'string' ? route.query.session : null));
const openedRow = ref<SessionRow | null>(null);
function showSession(id: string, row?: SessionRow) {
  openedRow.value = row ?? null;
  router.push({ query: { ...route.query, session: id } });
}
function closeSession() {
  const { session: _, ...rest } = route.query;
  router.push({ query: rest });
}
const enabled = () => !!projectId.value && view.value === 'overview';

const summary = useQuery({
  queryKey: ['analytics-summary', projectId, query],
  queryFn: ({ signal }) => unwrap(api.GET('/api/v1/projects/{projectId}/analytics/summary', { params: { path: { projectId: projectId.value }, query: query.value }, signal })),
  enabled,
  placeholderData: (p) => p,
});
const series = useQuery({
  queryKey: ['analytics-series', projectId, query],
  queryFn: ({ signal }) =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/timeseries', {
        // Daily buckets are UTC days (served from rollups, ADR 0009); hourly buckets use the viewer's time zone.
        params: { path: { projectId: projectId.value }, query: { ...query.value, ...(hourly.value ? { unit: 'hour' as const, tz } : { unit: 'day' as const }) } },
        signal,
      }),
    ),
  enabled,
  placeholderData: (p) => p,
});
const realtime = useQuery({
  queryKey: ['analytics-realtime', projectId, applicationId],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/realtime', {
        params: { path: { projectId: projectId.value }, query: applicationId.value !== 'all' ? { applicationId: applicationId.value } : {} },
      }),
    ),
  enabled,
  refetchInterval: () => (document.hidden ? false : 15_000),
});

type Card = { label: string; key: 'visitors' | 'pageviews' | 'sessions' | 'bounceRate' | 'avgSessionDurationSec' | 'pagesPerSession'; fmt: (n: number) => string; lowerIsBetter?: boolean; hint?: string };
const CARDS: Card[] = [
  { label: 'Visitors', key: 'visitors', fmt: formatNumber, hint: 'Estimated, cookie-free' },
  { label: 'Page views', key: 'pageviews', fmt: formatNumber },
  { label: 'Sessions', key: 'sessions', fmt: formatNumber },
  { label: 'Bounce rate', key: 'bounceRate', fmt: (n) => formatPercent(n, 0), lowerIsBetter: true },
  { label: 'Avg. session', key: 'avgSessionDurationSec', fmt: formatDuration },
  { label: 'Pages / session', key: 'pagesPerSession', fmt: (n) => n.toFixed(2) },
];
function change(c: Card): { text: string; good: boolean } | null {
  const d = summary.data.value;
  if (!d) return null;
  const cur = d.data[c.key];
  const prev = d.previous[c.key];
  if (!prev) return null;
  const pct = (cur - prev) / prev;
  if (Math.abs(pct) < 0.0005) return { text: '0%', good: true };
  return { text: `${pct > 0 ? '+' : ''}${(pct * 100).toFixed(0)}%`, good: c.lowerIsBetter ? pct < 0 : pct > 0 };
}

/** Zero-fill missing buckets so quiet periods read as 0 instead of being skipped. */
function filled(pts: { ts: string; pageviews: number; visitors: number }[]) {
  const unit = series.data.value?.unit;
  const by = new Map(pts.map((p) => [new Date(p.ts).getTime(), p]));
  const start = new Date(query.value.from!);
  if (unit === 'hour') start.setMinutes(0, 0, 0);
  else start.setUTCHours(0, 0, 0, 0);
  const end = new Date(query.value.to!).getTime();
  const out: { ts: string; pageviews: number; visitors: number }[] = [];
  for (let d = start; d.getTime() <= end && out.length < 1000; ) {
    out.push(by.get(d.getTime()) ?? { ts: d.toISOString(), pageviews: 0, visitors: 0 });
    d = new Date(d);
    if (unit === 'hour') d.setHours(d.getHours() + 1);
    else d.setUTCDate(d.getUTCDate() + 1);
  }
  // Keep any bucket the fill grid missed (e.g. rollup days in UTC), so no data is hidden.
  const seen = new Set(out.map((p) => new Date(p.ts).getTime()));
  return [...out, ...pts.filter((p) => !seen.has(new Date(p.ts).getTime()))].sort((a, b) => a.ts.localeCompare(b.ts));
}

const chartOption = computed(() => {
  const pts = filled(series.data.value?.data ?? []);
  return {
    legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10 },
    xAxis: { type: 'time', min: query.value.from, max: query.value.to },
    tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatNumber(v) },
    series: [
      { name: 'Page views', type: 'bar', barMaxWidth: 18, itemStyle: { color: 'rgba(99,102,241,0.35)', borderRadius: [3, 3, 0, 0] }, data: pts.map((p) => [p.ts, p.pageviews]) },
      { name: 'Visitors', type: 'line', smooth: true, symbol: 'circle', symbolSize: 5, showSymbol: pts.length <= 60, lineStyle: { width: 2, color: '#6366f1' }, itemStyle: { color: '#6366f1' }, data: pts.map((p) => [p.ts, p.visitors]) },
    ],
  };
});

function addFilter(key: keyof AnalyticsQuery, value: string) {
  if ((FILTER_KEYS as readonly string[]).includes(key)) filters[key as FilterKey] = value;
}
function removeFilter(k: FilterKey) {
  delete filters[k];
}
const activeFilters = computed(() => FILTER_KEYS.filter((k) => filters[k]).map((k) => ({ key: k, label: FILTER_LABELS[k], value: filters[k]! })));

// ---------- goals ----------
const goals = useQuery({
  queryKey: ['goals', projectId, query],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/goals', { params: { path: { projectId: projectId.value }, query: query.value } })),
  enabled,
});
const newGoal = reactive({ name: '', type: 'PATH' as 'PATH' | 'EVENT', value: '' });
const goalError = ref('');
const createGoal = useMutation({
  mutationFn: () => unwrap(api.POST('/api/v1/projects/{projectId}/goals', { params: { path: { projectId: projectId.value } }, body: { ...newGoal } })),
  onSuccess: () => {
    Object.assign(newGoal, { name: '', value: '' });
    goalError.value = '';
    qc.invalidateQueries({ queryKey: ['goals'] });
  },
  onError: (e) => (goalError.value = errorMessage(e)),
});
const deleteGoal = useMutation({
  mutationFn: (goalId: string) => unwrap(api.DELETE('/api/v1/goals/{goalId}', { params: { path: { goalId } } })),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['goals'] }),
});

// ---------- funnel ----------
const steps = ref<string[]>(['path:/', '']);
const funnelWindow = ref(60);
const funnelSteps = computed(() => steps.value.map((s) => s.trim()).filter((s) => /^(path|event):.+/.test(s)));
const funnel = useQuery({
  queryKey: ['analytics-funnel', projectId, query, funnelSteps, funnelWindow],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/funnel', {
        params: { path: { projectId: projectId.value }, query: { ...query.value, step: funnelSteps.value, windowMinutes: funnelWindow.value } },
      }),
    ),
  enabled: () => !!projectId.value && funnelSteps.value.length >= 2,
});
</script>

<template>
  <PageHeader title="Analytics" description="Privacy-friendly website analytics: no cookies, no IP addresses stored.">
    <template #actions>
    <div v-if="realtime.data.value" class="flex items-center gap-2 rounded-full border px-3 py-1 text-sm" title="Visitors active in the last 5 minutes">
      <span class="relative flex size-2"><span class="absolute inline-flex size-full animate-ping rounded-full bg-success/60" /><span class="relative inline-flex size-2 rounded-full bg-success" /></span>
      <span class="tabular-nums">{{ formatNumber(realtime.data.value.visitors) }}</span> online
    </div>
    </template>
  </PageHeader>

  <EmptyState v-if="projects.data.value && projects.data.value.data.length === 0" :icon="BarChart3" title="No projects" description="Create a project, add a website application and install the browser SDK." />
  <template v-else>
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <Select v-model="applicationId">
        <SelectTrigger class="w-48" aria-label="Application"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All applications</SelectItem>
          <SelectItem v-for="a in applications.data.value?.data ?? []" :key="a.id" :value="a.id">{{ a.name }}</SelectItem>
        </SelectContent>
      </Select>
      <Select v-model="range">
        <SelectTrigger class="w-40" aria-label="Time range"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem v-for="(label, k) in RANGES" :key="k" :value="k">{{ label }}</SelectItem></SelectContent>
      </Select>
      <button
        v-for="f in activeFilters"
        :key="f.key"
        class="flex items-center gap-1.5 rounded-full border bg-accent px-3 py-1 text-xs hover:bg-accent/70"
        :aria-label="`Remove filter ${f.label}`"
        @click="removeFilter(f.key)"
      >
        <span class="text-muted-foreground">{{ f.label }}</span> {{ f.value }} <X class="size-3" />
      </button>
    </div>

    <nav v-if="sessionsOn" class="mb-3 flex gap-1 border-b" aria-label="Analytics views">
      <RouterLink
        v-for="t in [{ to: '/analytics', label: 'Overview', id: 'overview' }, { to: '/analytics/sessions', label: 'Sessions', id: 'sessions' }]"
        :key="t.id"
        :to="{ path: t.to, query: (({ session: _s, ...q }) => q)(route.query) }"
        class="-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors"
        :class="view === t.id ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
        :aria-current="view === t.id ? 'page' : undefined"
      >{{ t.label }}</RouterLink>
    </nav>

    <template v-if="view === 'sessions'">
      <SessionsPanel v-if="projectId" :project-id="projectId" :query="query" @open="(id, row) => showSession(id, row)" />
      <SessionDialog v-if="projectId" :project-id="projectId" :session-id="openSession" :from="query.from!" :to="query.to!" :summary="openedRow?.sessionId === openSession ? openedRow : null" @close="closeSession" />
    </template>
    <template v-else>
    <ErrorState v-if="summary.error.value" :error="summary.error.value" class="mb-3" />

    <div class="mb-3 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <div v-for="c in CARDS" :key="c.key" class="rounded-xl border bg-card p-4">
        <div class="text-xs font-medium uppercase tracking-wide text-muted-foreground">{{ c.label }}</div>
        <Skeleton v-if="summary.isPending.value" class="mt-2 h-7 w-20" />
        <div v-else class="mt-1.5 flex items-baseline gap-2">
          <span class="text-2xl font-semibold tabular-nums">{{ c.fmt(summary.data.value?.data[c.key] ?? 0) }}</span>
          <span v-if="change(c)" class="text-xs font-medium" :class="change(c)!.good ? 'text-success' : 'text-destructive'" title="Compared with the previous period">{{ change(c)!.text }}</span>
        </div>
        <div v-if="c.hint" class="mt-1 text-xs text-muted-foreground">{{ c.hint }}</div>
      </div>
    </div>

    <div class="mb-3 rounded-xl border bg-card px-3 pt-2">
      <EChart :option="chartOption" height="260px" />
    </div>

    <div v-if="projectId" class="mb-3 grid gap-3 lg:grid-cols-2">
      <BreakdownCard :project-id="projectId" :query="query" :tabs="[
        { dimension: 'path', label: 'Pages', column: 'Page', filter: 'path' },
        { dimension: 'entry', label: 'Entry pages', column: 'Page', filter: 'path' },
        { dimension: 'exit', label: 'Exit pages', column: 'Page', filter: 'path' },
      ]" @filter="addFilter" />
      <BreakdownCard :project-id="projectId" :query="query" :tabs="[
        { dimension: 'referrer', label: 'Referrers', column: 'Source', filter: 'referrer' },
        { dimension: 'utm_source', label: 'UTM source', column: 'Source', filter: 'utmSource' },
        { dimension: 'utm_medium', label: 'Medium', column: 'Medium', filter: 'utmMedium' },
        { dimension: 'utm_campaign', label: 'Campaign', column: 'Campaign', filter: 'utmCampaign' },
      ]" @filter="addFilter" />
      <BreakdownCard :project-id="projectId" :query="query" :tabs="[
        { dimension: 'browser', label: 'Browsers', column: 'Browser', filter: 'browser' },
        { dimension: 'os', label: 'OS', column: 'Operating system', filter: 'os' },
        { dimension: 'device', label: 'Devices', column: 'Device', filter: 'device' },
        { dimension: 'screen', label: 'Screens', column: 'Screen' },
      ]" @filter="addFilter" />
      <BreakdownCard :project-id="projectId" :query="query" :tabs="[
        { dimension: 'country', label: 'Countries', column: 'Country', filter: 'country' },
        { dimension: 'language', label: 'Languages', column: 'Language' },
        { dimension: 'event', label: 'Custom events', column: 'Event', filter: 'event' },
      ]" @filter="addFilter" />
    </div>

    <div v-if="projectId" class="grid gap-3 lg:grid-cols-2">
      <section class="rounded-xl border bg-card p-4">
        <h2 class="mb-1 font-medium">Goals</h2>
        <p class="mb-3 text-xs text-muted-foreground">Share of sessions that reached a page (use a trailing * as a prefix wildcard) or fired an event.</p>
        <p v-if="goals.data.value?.data.length === 0" class="py-4 text-center text-sm text-muted-foreground">No goals yet.</p>
        <ul class="divide-y">
          <li v-for="g in goals.data.value?.data ?? []" :key="g.id" class="flex items-center gap-3 py-2 text-sm">
            <div class="min-w-0 flex-1">
              <div class="font-medium">{{ g.name }}</div>
              <div class="truncate font-mono text-xs text-muted-foreground">{{ g.type === 'PATH' ? 'page' : 'event' }}: {{ g.value }}</div>
            </div>
            <div class="text-right tabular-nums">
              <div>{{ formatPercent(g.conversionRate) }}</div>
              <div class="text-xs text-muted-foreground">{{ formatNumber(g.conversions) }} / {{ formatNumber(g.sessions) }}</div>
            </div>
            <Button v-if="canManage" variant="ghost" size="icon" :aria-label="`Delete goal ${g.name}`" @click="deleteGoal.mutate(g.id)"><Trash2 class="size-4" /></Button>
          </li>
        </ul>
        <form v-if="canManage" class="mt-3 flex flex-wrap gap-2" @submit.prevent="createGoal.mutate()">
          <Input v-model="newGoal.name" placeholder="Goal name" class="w-36" aria-label="Goal name" required />
          <Select v-model="newGoal.type">
            <SelectTrigger class="w-28" aria-label="Goal type"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="PATH">Page</SelectItem><SelectItem value="EVENT">Event</SelectItem></SelectContent>
          </Select>
          <Input v-model="newGoal.value" :placeholder="newGoal.type === 'PATH' ? '/thank-you' : 'signup'" class="min-w-32 flex-1" aria-label="Goal value" required />
          <Button type="submit" :disabled="createGoal.isPending.value"><Plus class="size-4" /> Add</Button>
          <p v-if="goalError" class="w-full text-sm text-destructive">{{ goalError }}</p>
        </form>
      </section>

      <section class="rounded-xl border bg-card p-4">
        <h2 class="mb-1 font-medium">Funnel</h2>
        <p class="mb-3 text-xs text-muted-foreground">Steps as <code>path:/pricing</code> or <code>event:signup</code>, completed in order within the time window.</p>
        <div class="space-y-2">
          <div v-for="(_, i) in steps" :key="i" class="flex items-center gap-2">
            <span class="w-5 text-right text-xs text-muted-foreground">{{ i + 1 }}</span>
            <Input v-model="steps[i]" class="font-mono text-xs" :aria-label="`Funnel step ${i + 1}`" placeholder="path:/checkout" />
            <Button v-if="steps.length > 2" variant="ghost" size="icon" :aria-label="`Remove step ${i + 1}`" @click="steps.splice(i, 1)"><X class="size-4" /></Button>
          </div>
          <div class="flex items-center gap-2">
            <Button v-if="steps.length < 8" variant="outline" size="sm" @click="steps.push('')"><Plus class="size-4" /> Step</Button>
            <span class="ml-auto text-xs text-muted-foreground">Window (min)</span>
            <Input v-model.number="funnelWindow" type="number" min="1" max="10080" class="w-24" aria-label="Funnel window in minutes" />
          </div>
        </div>
        <ErrorState v-if="funnel.error.value" :error="funnel.error.value" class="mt-3" />
        <ol v-if="funnel.data.value" class="mt-4 space-y-2">
          <li v-for="(st, i) in funnel.data.value.data" :key="i" class="text-sm">
            <div class="mb-1 flex justify-between gap-3">
              <span class="truncate font-mono text-xs">{{ st.type }}: {{ st.value }}</span>
              <span class="shrink-0 tabular-nums">{{ formatNumber(st.sessions) }} · {{ formatPercent(st.conversion, 0) }}</span>
            </div>
            <div class="h-2 overflow-hidden rounded-full bg-muted"><div class="h-full rounded-full bg-primary" :style="{ width: `${st.conversion * 100}%` }" /></div>
            <div v-if="i > 0 && st.dropOff" class="mt-0.5 text-xs text-muted-foreground">−{{ formatNumber(st.dropOff) }} dropped off</div>
          </li>
        </ol>
      </section>
    </div>
    </template>
  </template>
</template>
