<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeft, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, EyeOff, Filter, GitMerge, RotateCcw, X } from '@lucide/vue';
import { useRoute, useRouter } from 'vue-router';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { api, errorMessage, unwrap, type IssueStatus } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime, formatNumber, formatPercent, timeAgo } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import StackTrace from '@/components/app/StackTrace.vue';
import CopyButton from '@/components/app/CopyButton.vue';
import SessionJourney from '@/components/analytics/SessionJourney.vue';
import IssueTags from '@/components/app/IssueTags.vue';
import IssueEventList from '@/components/app/IssueEventList.vue';
import EventBreadcrumbs from '@/components/app/EventBreadcrumbs.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useBranding } from '@/stores/branding';

const brand = useBranding();
const props = defineProps<{ issueId: string }>();
const auth = useAuth();
const qc = useQueryClient();
const canManage = computed(() => auth.can('issue:manage'));
const orgId = auth.currentOrg!.id;

const route = useRoute();
const router = useRouter();
const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '');

// Period of the chart and of every statistic on the page (users, sessions, tags), kept in the URL.
type Period = '24h' | '7d' | '14d' | '30d';
const PERIODS: { value: Period; label: string; long: string; days: number }[] = [
  { value: '24h', label: '24 h', long: '24 hours', days: 1 },
  { value: '7d', label: '7 d', long: '7 days', days: 7 },
  { value: '14d', label: '14 d', long: '14 days', days: 14 },
  { value: '30d', label: '30 d', long: '30 days', days: 30 },
];
const period = ref<Period>(PERIODS.some((p) => p.value === q('period')) ? (q('period') as Period) : '14d');
const periodInfo = computed(() => PERIODS.find((p) => p.value === period.value)!);

const issue = useQuery({
  queryKey: ['issue', () => props.issueId, period],
  queryFn: () => unwrap(api.GET('/api/v1/issues/{issueId}', { params: { path: { issueId: props.issueId }, query: { period: period.value } } })),
  placeholderData: (p) => p,
});

// Tag filters (`key=value`, at most 5, one value per key) narrow the events, the event list and the tag panel;
// the chart and the cards stay whole-issue. Kept in the URL (`?tag=`).
const qTags = route.query.tag;
const filters = ref<string[]>((Array.isArray(qTags) ? qTags : qTags ? [qTags] : []).filter((t): t is string => typeof t === 'string' && t.includes('=')).slice(0, 5));
const TAG_LABELS: Record<string, string> = { environment: 'Environment', release: 'Release', browser: 'Browser', os: 'OS', device: 'Device', url: 'URL', service: 'Service', host: 'Host' };
const chips = computed(() =>
  filters.value.map((f) => {
    const i = f.indexOf('=');
    const key = f.slice(0, i);
    return { f, label: TAG_LABELS[key] ?? key.replace(/^tag:/, ''), value: f.slice(i + 1) };
  }),
);
function toggleFilter(key: string, value: string) {
  const f = `${key}=${value}`;
  if (filters.value.includes(f)) filters.value = filters.value.filter((x) => x !== f);
  else filters.value = [...filters.value.filter((x) => !x.startsWith(`${key}=`)), f].slice(-5);
}
const tagQuery = () => (filters.value.length ? { tag: filters.value } : {});

// The event shown: the newest, the oldest, or one by id (`?event=` in the URL, shareable). Its neighbours are
// fetched with its cursor in both directions, so stepping is instant and the buttons know where the ends are.
type ErrorEvent = NonNullable<Awaited<ReturnType<typeof fetchPage>>['data'][number]>;
type Anchor = { kind: 'newest' } | { kind: 'oldest' } | { kind: 'id'; id: string };
const anchor = ref<Anchor>(q('event') ? { kind: 'id', id: q('event') } : { kind: 'newest' });
const tab = ref<'event' | 'list'>('event');
function fetchPage(order: 'asc' | 'desc', cursor?: string) {
  return unwrap(
    api.GET('/api/v1/issues/{issueId}/events', { params: { path: { issueId: props.issueId }, query: { limit: 1, order, ...(cursor ? { cursor } : {}), ...tagQuery() } } }),
  );
}
const current = useQuery({
  queryKey: ['issue-event', () => props.issueId, anchor, filters],
  queryFn: async (): Promise<ErrorEvent | null> => {
    const a = anchor.value;
    if (a.kind === 'id') return (await unwrap(api.GET('/api/v1/issues/{issueId}/events/{eventId}', { params: { path: { issueId: props.issueId, eventId: a.id } } }))).data;
    return (await fetchPage(a.kind === 'oldest' ? 'asc' : 'desc')).data[0] ?? null;
  },
  placeholderData: (p) => p,
});
const event = computed(() => current.data.value ?? undefined);
const neighbour = (order: 'asc' | 'desc') =>
  useQuery({
    queryKey: ['issue-event-step', () => props.issueId, order, () => event.value?.cursor, filters],
    queryFn: async () => (await fetchPage(order, event.value!.cursor)).data[0] ?? null,
    enabled: () => !!event.value,
  });
const olderEvent = neighbour('desc');
const newerEvent = neighbour('asc');
function show(e: ErrorEvent | null | undefined) {
  if (!e) return;
  qc.setQueryData(['issue-event', props.issueId, { kind: 'id', id: e.eventId }, filters.value], e);
  anchor.value = { kind: 'id', id: e.eventId };
}
function select(eventId: string) {
  anchor.value = { kind: 'id', id: eventId };
  tab.value = 'event';
}
// A new filter starts again from the newest matching event.
watch(filters, () => (anchor.value = { kind: 'newest' }));
watch([period, anchor, filters], () =>
  router.replace({
    query: {
      ...route.query,
      period: period.value === '14d' ? undefined : period.value,
      event: anchor.value.kind === 'id' ? anchor.value.id : undefined,
      tag: filters.value.length ? filters.value : undefined,
    },
  }),
);
const activity = useQuery({
  queryKey: ['issue-activity', () => props.issueId],
  queryFn: () => unwrap(api.GET('/api/v1/issues/{issueId}/activity', { params: { path: { issueId: props.issueId } } })),
});
const members = useQuery({
  queryKey: ['members', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/members', { params: { path: { orgId } } })),
  enabled: canManage,
});

const actionError = ref('');
type PatchBody = { status?: IssueStatus; assigneeId?: string | null; inNextRelease?: boolean; ignoreUntil?: string; ignoreForEvents?: number };
const patch = useMutation({
  mutationFn: (body: PatchBody) =>
    unwrap(api.PATCH('/api/v1/issues/{issueId}', { params: { path: { issueId: props.issueId } }, body })),
  onSuccess: () => {
    actionError.value = '';
    qc.invalidateQueries({ queryKey: ['issue'] });
    qc.invalidateQueries({ queryKey: ['issue-activity'] });
    qc.invalidateQueries({ queryKey: ['issues'] });
  },
  onError: (e) => (actionError.value = errorMessage(e)),
});
const HOUR = 3_600_000;
const ignoreFor = (ms: number) => patch.mutate({ status: 'ignored', ignoreUntil: new Date(Date.now() + ms).toISOString() });
const ignoreCount = (n: number) => patch.mutate({ status: 'ignored', ignoreForEvents: n });
/** "Ignored until …" / "Resolved in next release" (ADR 0043). */
const statusDetail = computed(() => {
  const i = issue.data.value?.data;
  if (!i) return null;
  if (i.status === 'resolved' && i.resolvedInNextRelease) return `Resolved in next release${i.lastRelease ? ` (after ${i.lastRelease})` : ''}`;
  if (i.status === 'ignored' && i.ignoreUntil) return `Ignored until ${formatDateTime(i.ignoreUntil)}`;
  if (i.status === 'ignored' && i.ignoreUntilTimesSeen !== null) {
    const left = Math.max(1, i.ignoreUntilTimesSeen - i.timesSeen);
    return `Ignored for ${formatNumber(left)} more ${left === 1 ? 'event' : 'events'}`;
  }
  return null;
});
// A merged issue lives on in the one it was merged into.
watch(
  () => issue.data.value?.data,
  (i) => {
    if (i?.status === 'merged' && i.mergedInto) router.replace(`/issues/${i.mergedInto}`);
  },
);
const assignee = ref('none');
watch(() => issue.data.value?.data.assignee?.id, (id) => (assignee.value = id ?? 'none'), { immediate: true });
function onAssign(v: unknown) {
  const id = String(v);
  if (id !== (issue.data.value?.data.assignee?.id ?? 'none')) patch.mutate({ assigneeId: id === 'none' ? null : id });
}

const comment = ref('');
const addComment = useMutation({
  mutationFn: () => unwrap(api.POST('/api/v1/issues/{issueId}/comments', { params: { path: { issueId: props.issueId } }, body: { text: comment.value } })),
  onSuccess: () => {
    comment.value = '';
    qc.invalidateQueries({ queryKey: ['issue-activity'] });
  },
  onError: (e) => (actionError.value = errorMessage(e)),
});

/** Hourly counts, summed into 6-hour bars over 30 days so the bars stay readable. */
const chart = computed(() => {
  const series = issue.data.value?.stats.series ?? [];
  const bucket = period.value === '30d' ? 6 * 3_600_000 : 3_600_000;
  const sums = new Map<number, number>();
  for (const p of series) {
    const t = Math.floor(Date.parse(p.ts) / bucket) * bucket;
    sums.set(t, (sums.get(t) ?? 0) + p.count);
  }
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatNumber(v) },
    series: [{ name: 'Events', type: 'bar', barMaxWidth: 6, itemStyle: { color: '#ef4444' }, data: [...sums].map(([t, n]) => [t, n]) }],
    xAxis: { type: 'time', min: Date.now() - periodInfo.value.days * 86_400_000, max: Date.now() },
  };
});

interface Crumb { timestamp?: string; category?: string; level?: string; message?: string; data?: Record<string, unknown> }
const data = computed(
  () => (event.value?.data ?? {}) as { exceptions?: never[]; breadcrumbs?: Crumb[]; request?: Record<string, unknown>; tags?: Record<string, unknown>; user_id?: string; client?: { browser?: string; os?: string; device?: string } },
);
/** Custom tags and attributes as rows; objects shown as JSON. */
const tagRows = computed(() =>
  Object.entries({ ...data.value.tags, ...event.value?.attributes }).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)] as [string, string]),
);
const context = computed(() => {
  const e = event.value;
  if (!e) return [];
  return ([
    ['Time', formatDateTime(e.ts)], ['Environment', e.environment], ['Release', e.release], ['Service', e.service], ['Host', e.hostId],
    ['Browser', data.value.client ? [data.value.client.browser, data.value.client.os, data.value.client.device].filter(Boolean).join(' · ') : null],
    ['User', e.userId], ['Session', e.sessionId], ['Request', e.requestId], ['Span', e.spanId], ['Event ID', e.eventId],
  ] as [string, string | null][]).filter(([, v]) => v);
});
/** Share of visits (with analytics) that had no page view or event after this error. */
const outcome = computed(() => {
  const o = issue.data.value?.stats.sessionOutcome;
  if (!o) return null;
  const share = o.ended / o.tracked;
  const scope = o.sampled < (issue.data.value?.stats.sessions ?? 0) ? `the ${formatNumber(o.sampled)} most recent sessions` : 'the sessions';
  return { share, title: `${formatNumber(o.ended)} of ${formatNumber(o.tracked)} visits with website analytics (of ${scope}) had no page view or event after this error` };
});
const statusLabel: Record<string, string> = {
  first_seen: 'First seen', regressed: 'Regressed', unignored: 'Back after ignore', status: 'Status changed', assigned: 'Assigned', comment: 'Comment', merged: 'Merged',
};
</script>

<template>
  <RouterLink to="/issues" class="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft class="size-4" /> Issues</RouterLink>
  <ErrorState v-if="issue.error.value" :error="issue.error.value" />
  <Skeleton v-else-if="issue.isPending.value" class="h-24 w-full" />
  <template v-else-if="issue.data.value">
    <div class="mb-4 flex flex-wrap items-start gap-4">
      <div class="min-w-0 flex-1">
        <h1 class="break-words text-xl font-semibold">{{ issue.data.value.data.title }}</h1>
        <p v-if="issue.data.value.data.culprit" class="mt-1 font-mono text-sm text-muted-foreground">{{ issue.data.value.data.culprit }}</p>
        <div class="mt-2 flex flex-wrap gap-2 text-xs">
          <span class="rounded bg-muted px-2 py-0.5" :class="statusDetail ? '' : 'capitalize'" data-testid="issue-status">{{ statusDetail ?? issue.data.value.data.status }}</span>
          <span v-if="issue.data.value.data.regressedAt && issue.data.value.data.status === 'unresolved'" class="rounded bg-amber-500/15 px-2 py-0.5 text-amber-700 dark:text-amber-300">Regressed {{ timeAgo(issue.data.value.data.regressedAt) }}</span>
          <span class="rounded bg-muted px-2 py-0.5 capitalize">{{ issue.data.value.data.level }}</span>
          <span class="rounded bg-muted px-2 py-0.5" title="How this issue was grouped">grouped by {{ issue.data.value.data.grouping }}</span>
          <span v-for="env in issue.data.value.data.environments" :key="env" class="rounded bg-muted px-2 py-0.5">{{ env }}</span>
        </div>
      </div>
      <div v-if="canManage" class="flex flex-wrap items-center gap-2">
        <Select v-model="assignee" @update:model-value="onAssign">
          <SelectTrigger class="w-44" aria-label="Assignee"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="none">Unassigned</SelectItem>
            <SelectItem v-for="m in members.data.value?.data ?? []" :key="m.userId" :value="m.userId">{{ m.name }}</SelectItem>
          </SelectContent>
        </Select>
        <template v-if="issue.data.value.data.status === 'unresolved'">
          <div class="flex">
            <Button class="rounded-r-none" @click="patch.mutate({ status: 'resolved' })"><CheckCircle2 class="size-4" /> Resolve</Button>
            <DropdownMenu>
              <DropdownMenuTrigger as-child>
                <Button class="rounded-l-none border-l border-primary-foreground/20 px-2" aria-label="More ways to resolve"><ChevronDown class="size-4" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" class="w-64">
                <DropdownMenuItem @select="patch.mutate({ status: 'resolved' })">
                  <div><div>Resolve now</div><div class="text-xs text-muted-foreground">Reopens if it happens again</div></div>
                </DropdownMenuItem>
                <DropdownMenuItem @select="patch.mutate({ status: 'resolved', inNextRelease: true })">
                  <div><div>Resolve in next release</div><div class="text-xs text-muted-foreground">Reopens only in a release it was not seen in{{ issue.data.value.data.lastRelease ? ` (after ${issue.data.value.data.lastRelease})` : '' }}</div></div>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button variant="outline"><EyeOff class="size-4" /> Ignore <ChevronDown class="size-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-60">
              <DropdownMenuItem @select="patch.mutate({ status: 'ignored' })">Ignore forever</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel class="text-xs font-normal text-muted-foreground">Until it happens after</DropdownMenuLabel>
              <DropdownMenuItem @select="ignoreFor(HOUR)">1 hour</DropdownMenuItem>
              <DropdownMenuItem @select="ignoreFor(24 * HOUR)">24 hours</DropdownMenuItem>
              <DropdownMenuItem @select="ignoreFor(7 * 24 * HOUR)">7 days</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel class="text-xs font-normal text-muted-foreground">Until it happens again</DropdownMenuLabel>
              <DropdownMenuItem v-for="n in [10, 100, 1000]" :key="n" @select="ignoreCount(n)">{{ formatNumber(n) }} more times</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </template>
        <Button v-else variant="outline" @click="patch.mutate({ status: 'unresolved' })"><RotateCcw class="size-4" /> Reopen</Button>
      </div>
    </div>
    <p v-if="actionError" role="alert" class="mb-3 text-sm text-destructive">{{ actionError }}</p>

    <div class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
      <div class="rounded-xl border bg-card p-4"><div class="text-xs uppercase tracking-wide text-muted-foreground">Events</div><div class="mt-1 text-2xl font-semibold tabular-nums">{{ formatNumber(issue.data.value.data.timesSeen) }}</div></div>
      <div v-if="issue.data.value.stats.sessions" class="rounded-xl border bg-card p-4" data-testid="issue-sessions">
        <div class="text-xs uppercase tracking-wide text-muted-foreground" :title="`Distinct visits (browser SDK sessions) this error happened in during the last ${periodInfo.long}`">Sessions · {{ periodInfo.label }}</div>
        <div class="mt-1 text-2xl font-semibold tabular-nums">{{ formatNumber(issue.data.value.stats.sessions) }}</div>
        <div v-if="outcome" class="text-xs" :class="outcome.share >= 0.5 ? 'text-destructive' : 'text-muted-foreground'" :title="outcome.title">
          {{ formatPercent(outcome.share, 0) }} left right after
        </div>
        <div v-if="issue.data.value.stats.users" class="text-xs text-muted-foreground">{{ formatNumber(issue.data.value.stats.users) }} signed-in {{ issue.data.value.stats.users === 1 ? 'user' : 'users' }}</div>
      </div>
      <div v-else class="rounded-xl border bg-card p-4"><div class="text-xs uppercase tracking-wide text-muted-foreground" :title="`Distinct users this error happened to during the last ${periodInfo.long}`">Users · {{ periodInfo.label }}</div><div class="mt-1 text-2xl font-semibold tabular-nums">{{ formatNumber(issue.data.value.stats.users) }}</div></div>
      <div class="rounded-xl border bg-card p-4"><div class="text-xs uppercase tracking-wide text-muted-foreground">First seen</div><div class="mt-1 font-medium">{{ timeAgo(issue.data.value.data.firstSeen) }}</div><div class="text-xs text-muted-foreground">{{ issue.data.value.data.firstRelease ?? 'no release' }}</div></div>
      <div class="rounded-xl border bg-card p-4"><div class="text-xs uppercase tracking-wide text-muted-foreground">Last seen</div><div class="mt-1 font-medium">{{ timeAgo(issue.data.value.data.lastSeen) }}</div><div class="text-xs text-muted-foreground">{{ issue.data.value.data.lastRelease ?? 'no release' }}</div></div>
    </div>
    <div class="mb-4 rounded-xl border bg-card px-3 pt-2">
      <div class="flex items-center justify-between gap-2 pt-1">
        <span class="text-xs text-muted-foreground">Events · last {{ periodInfo.long }}</span>
        <div class="flex rounded-lg border p-0.5" role="tablist" aria-label="Period">
          <button
            v-for="p in PERIODS"
            :key="p.value"
            role="tab"
            :aria-selected="period === p.value"
            class="rounded-md px-2 py-0.5 text-xs"
            :class="period === p.value ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground'"
            @click="period = p.value"
          >
            {{ p.label }}
          </button>
        </div>
      </div>
      <EChart :option="chart" height="140px" />
    </div>

    <div class="grid gap-4 lg:grid-cols-[1fr_340px]">
      <section class="min-w-0 rounded-xl border bg-card p-4" data-testid="event">
        <div class="mb-3 flex flex-wrap items-center gap-2">
          <div class="flex rounded-lg border p-0.5" role="tablist" aria-label="Events view">
            <button role="tab" :aria-selected="tab === 'event'" class="rounded-md px-3 py-0.5 text-sm" :class="tab === 'event' ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground'" @click="tab = 'event'">Event</button>
            <button role="tab" :aria-selected="tab === 'list'" class="rounded-md px-3 py-0.5 text-sm" :class="tab === 'list' ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground'" @click="tab = 'list'">All events</button>
          </div>
          <template v-if="tab === 'event'">
            <span v-if="event" class="text-sm text-muted-foreground" data-testid="event-time">{{ formatDateTime(event.ts) }}</span>
            <span v-if="event && !newerEvent.data.value && newerEvent.isFetched.value" class="rounded bg-muted px-1.5 text-xs text-muted-foreground">latest</span>
            <span v-else-if="event && !olderEvent.data.value && olderEvent.isFetched.value" class="rounded bg-muted px-1.5 text-xs text-muted-foreground">first</span>
            <div class="ml-auto flex gap-1">
              <Button variant="outline" size="icon" aria-label="Newest event" title="Newest" :disabled="!newerEvent.data.value" @click="anchor = { kind: 'newest' }"><ChevronsLeft class="size-4" /></Button>
              <Button variant="outline" size="icon" aria-label="Newer event" title="Newer" :disabled="!newerEvent.data.value" @click="show(newerEvent.data.value)"><ChevronLeft class="size-4" /></Button>
              <Button variant="outline" size="icon" aria-label="Older event" title="Older" :disabled="!olderEvent.data.value" @click="show(olderEvent.data.value)"><ChevronRight class="size-4" /></Button>
              <Button variant="outline" size="icon" aria-label="Oldest event" title="Oldest" :disabled="!olderEvent.data.value" @click="anchor = { kind: 'oldest' }"><ChevronsRight class="size-4" /></Button>
            </div>
          </template>
        </div>
        <div v-if="chips.length" class="mb-3 flex flex-wrap items-center gap-1.5 rounded-lg border bg-accent/30 px-2 py-1.5 text-xs" data-testid="event-filters">
          <Filter class="size-3.5 text-muted-foreground" aria-hidden="true" />
          <span class="text-muted-foreground">Only events with</span>
          <button
            v-for="c in chips"
            :key="c.f"
            type="button"
            class="inline-flex items-center gap-1 rounded bg-background px-1.5 py-0.5 ring-1 ring-primary/40 hover:ring-primary"
            :aria-label="`Remove filter ${c.label} ${c.value}`"
            @click="filters = filters.filter((x) => x !== c.f)"
          >
            <span class="text-muted-foreground">{{ c.label }}</span> <span class="max-w-48 truncate font-mono">{{ c.value }}</span> <X class="size-3" />
          </button>
          <button type="button" class="ml-auto text-primary hover:underline" @click="filters = []">Clear</button>
          <span class="basis-full text-muted-foreground">The chart and totals above count all events.</span>
        </div>
        <IssueEventList v-if="tab === 'list'" :issue-id="issueId" :selected-id="event?.eventId" :filters="filters" @select="select" />
        <ErrorState v-else-if="current.error.value" :error="current.error.value" />
        <p v-else-if="current.isFetched.value && !event" class="py-6 text-center text-sm text-muted-foreground">No events match the filters.</p>
        <template v-else-if="event">
          <StackTrace :exceptions="(data.exceptions ?? []) as never" />

          <h3 class="mb-2 mt-6 text-sm font-medium">Context</h3>
          <dl class="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1 text-xs">
            <template v-for="[k, v] in context" :key="k"><dt class="text-muted-foreground">{{ k }}</dt><dd class="truncate font-mono">{{ v }}</dd></template>
            <template v-if="event.traceId">
              <dt class="text-muted-foreground">Trace</dt>
              <dd><RouterLink :to="{ path: '/logs', query: { project: issue.data.value.data.projectId, trace: event.traceId, range: '24h' } }" class="font-mono text-primary hover:underline">{{ event.traceId }} → related logs</RouterLink></dd>
            </template>
            <template v-if="data.request">
              <dt class="text-muted-foreground">Request</dt><dd class="break-all font-mono">{{ data.request.method }} {{ data.request.route ?? data.request.url }}</dd>
            </template>
          </dl>

          <SessionJourney
            v-if="event.sessionId"
            :key="event.eventId"
            :project-id="issue.data.value.data.projectId"
            :session-id="event.sessionId"
            :event-id="event.eventId"
            :ts="event.ts"
          />

          <template v-if="data.breadcrumbs?.length">
            <h3 class="mb-2 mt-6 text-sm font-medium">Breadcrumbs <span class="text-xs font-normal text-muted-foreground">· newest first, time before the error</span></h3>
            <EventBreadcrumbs :key="event.eventId" :crumbs="data.breadcrumbs" :error-ts="event.ts" />
          </template>

          <template v-if="tagRows.length">
            <div class="mb-2 mt-6 flex items-center justify-between text-sm font-medium">Tags &amp; attributes <CopyButton :text="JSON.stringify({ ...data.tags, ...event.attributes }, null, 2)" label="Copy JSON" /></div>
            <dl class="grid grid-cols-[minmax(6rem,max-content)_1fr] overflow-hidden rounded-lg border text-xs" data-testid="event-tags">
              <template v-for="[k, v] in tagRows" :key="k">
                <dt class="border-b bg-muted/40 px-3 py-1 font-mono text-muted-foreground [&:nth-last-child(2)]:border-b-0">{{ k }}</dt>
                <dd class="break-all border-b px-3 py-1 font-mono last:border-b-0">{{ v }}</dd>
              </template>
            </dl>
          </template>
        </template>
      </section>

      <aside class="space-y-4">
        <IssueTags :issue-id="issueId" :period="period" :period-label="`last ${periodInfo.long}`" :filters="filters" @toggle="toggleFilter" />
        <section class="rounded-xl border bg-card p-4 text-sm">
          <h2 class="mb-3 font-medium">Activity</h2>
          <ol class="space-y-3">
            <li v-for="a in activity.data.value?.data ?? []" :key="a.id">
              <div class="text-xs text-muted-foreground">{{ statusLabel[a.kind] ?? a.kind }} · {{ a.user?.name ?? brand.branding.productName }} · {{ timeAgo(a.ts) }}</div>
              <p v-if="a.kind === 'comment'" class="mt-0.5 whitespace-pre-wrap break-words">{{ a.data.text }}</p>
              <p v-else-if="a.kind === 'status'" class="mt-0.5">{{ a.data.from }} → {{ a.data.to }}</p>
              <p v-else-if="a.kind === 'regressed' && a.data.release" class="mt-0.5">in {{ a.data.release }}</p>
              <p v-else-if="a.kind === 'unignored'" class="mt-0.5">{{ a.data.reason === 'count' ? 'reached its event count' : 'happened after the ignore period' }}</p>
              <p v-else-if="a.kind === 'assigned' && a.data.reason" class="mt-0.5 text-xs text-muted-foreground">{{ a.data.reason }}</p>
              <template v-else-if="a.kind === 'merged'">
                <p v-if="a.data.into" class="mt-0.5">into <RouterLink :to="`/issues/${(a.data.into as { id: string }).id}`" class="text-primary hover:underline">{{ (a.data.into as { title: string }).title }}</RouterLink></p>
                <ul v-else class="mt-0.5 space-y-0.5">
                  <li v-for="m in a.data.issues as { id: string; title: string }[]" :key="m.id" class="flex items-start gap-1"><GitMerge class="mt-0.5 size-3 shrink-0 text-muted-foreground" />{{ m.title }}</li>
                </ul>
              </template>
            </li>
          </ol>
          <form v-if="canManage" class="mt-4 space-y-2" @submit.prevent="addComment.mutate()">
            <Textarea v-model="comment" rows="3" placeholder="Add a comment…" aria-label="Comment" />
            <Button type="submit" size="sm" :disabled="!comment.trim() || addComment.isPending.value">Comment</Button>
          </form>
        </section>
      </aside>
    </div>
  </template>
</template>
