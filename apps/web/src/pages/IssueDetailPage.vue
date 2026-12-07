<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeft, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, EyeOff, GitMerge, RotateCcw } from '@lucide/vue';
import { useRouter } from 'vue-router';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { api, errorMessage, unwrap, type IssueStatus } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime, formatNumber, formatPercent, timeAgo } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import EChart from '@/components/app/EChart.vue';
import StackTrace from '@/components/app/StackTrace.vue';
import CopyButton from '@/components/app/CopyButton.vue';
import SessionJourney from '@/components/analytics/SessionJourney.vue';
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

const issue = useQuery({
  queryKey: ['issue', () => props.issueId],
  queryFn: () => unwrap(api.GET('/api/v1/issues/{issueId}', { params: { path: { issueId: props.issueId } } })),
});
const eventsCursor = ref<string | undefined>(undefined);
const cursorStack = ref<(string | undefined)[]>([]);
const events = useQuery({
  queryKey: ['issue-events', () => props.issueId, eventsCursor],
  queryFn: () =>
    unwrap(api.GET('/api/v1/issues/{issueId}/events', { params: { path: { issueId: props.issueId }, query: { limit: 1, ...(eventsCursor.value ? { cursor: eventsCursor.value } : {}) } } })),
  placeholderData: (p) => p,
});
const event = computed(() => events.data.value?.data[0]);
function older() {
  cursorStack.value.push(eventsCursor.value);
  eventsCursor.value = events.data.value?.nextCursor ?? undefined;
}
function newer() {
  eventsCursor.value = cursorStack.value.pop();
}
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
const router = useRouter();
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

const chart = computed(() => ({
  tooltip: { trigger: 'axis', valueFormatter: (v: number) => formatNumber(v) },
  series: [{ name: 'Events', type: 'bar', barMaxWidth: 6, itemStyle: { color: '#ef4444' }, data: (issue.data.value?.stats.series ?? []).map((p) => [p.ts, p.count]) }],
  xAxis: { type: 'time', min: Date.now() - 14 * 86_400_000, max: Date.now() },
}));

interface Crumb { timestamp?: string; category?: string; level?: string; message?: string; data?: Record<string, unknown> }
const data = computed(() => (event.value?.data ?? {}) as { exceptions?: never[]; breadcrumbs?: Crumb[]; request?: Record<string, unknown>; tags?: Record<string, unknown>; user_id?: string });
const context = computed(() => {
  const e = event.value;
  if (!e) return [];
  return ([
    ['Time', formatDateTime(e.ts)], ['Environment', e.environment], ['Release', e.release], ['Service', e.service], ['Host', e.hostId],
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
        <div class="text-xs uppercase tracking-wide text-muted-foreground" title="Distinct visits (browser SDK sessions) this error happened in during the last 14 days">Sessions · 14 days</div>
        <div class="mt-1 text-2xl font-semibold tabular-nums">{{ formatNumber(issue.data.value.stats.sessions) }}</div>
        <div v-if="outcome" class="text-xs" :class="outcome.share >= 0.5 ? 'text-destructive' : 'text-muted-foreground'" :title="outcome.title">
          {{ formatPercent(outcome.share, 0) }} left right after
        </div>
        <div v-if="issue.data.value.stats.users" class="text-xs text-muted-foreground">{{ formatNumber(issue.data.value.stats.users) }} signed-in {{ issue.data.value.stats.users === 1 ? 'user' : 'users' }}</div>
      </div>
      <div v-else class="rounded-xl border bg-card p-4"><div class="text-xs uppercase tracking-wide text-muted-foreground" title="Distinct users this error happened to during the last 14 days">Users · 14 days</div><div class="mt-1 text-2xl font-semibold tabular-nums">{{ formatNumber(issue.data.value.stats.users) }}</div></div>
      <div class="rounded-xl border bg-card p-4"><div class="text-xs uppercase tracking-wide text-muted-foreground">First seen</div><div class="mt-1 font-medium">{{ timeAgo(issue.data.value.data.firstSeen) }}</div><div class="text-xs text-muted-foreground">{{ issue.data.value.data.firstRelease ?? 'no release' }}</div></div>
      <div class="rounded-xl border bg-card p-4"><div class="text-xs uppercase tracking-wide text-muted-foreground">Last seen</div><div class="mt-1 font-medium">{{ timeAgo(issue.data.value.data.lastSeen) }}</div><div class="text-xs text-muted-foreground">{{ issue.data.value.data.lastRelease ?? 'no release' }}</div></div>
    </div>
    <div class="mb-4 rounded-xl border bg-card px-3 pt-2"><EChart :option="chart" height="140px" /></div>

    <div class="grid gap-4 lg:grid-cols-[1fr_340px]">
      <section class="min-w-0 rounded-xl border bg-card p-4">
        <div class="mb-3 flex items-center gap-2">
          <h2 class="font-medium">Event</h2>
          <span v-if="event" class="text-sm text-muted-foreground">{{ formatDateTime(event.ts) }}</span>
          <div class="ml-auto flex gap-1">
            <Button variant="outline" size="icon" aria-label="Newer event" :disabled="cursorStack.length === 0" @click="newer"><ChevronLeft class="size-4" /></Button>
            <Button variant="outline" size="icon" aria-label="Older event" :disabled="!events.data.value?.nextCursor" @click="older"><ChevronRight class="size-4" /></Button>
          </div>
        </div>
        <template v-if="event">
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
            <h3 class="mb-2 mt-6 text-sm font-medium">Breadcrumbs</h3>
            <ol class="overflow-hidden rounded-lg border text-xs">
              <li v-for="(b, i) in [...data.breadcrumbs].reverse()" :key="i" class="grid grid-cols-[5.5rem_5.5rem_1fr] gap-2 border-b px-3 py-1.5 last:border-b-0" :class="b.level === 'error' ? 'bg-red-500/5' : ''">
                <span class="text-muted-foreground">{{ b.timestamp ? new Date(b.timestamp).toLocaleTimeString() : '' }}</span>
                <span class="font-medium">{{ b.category }}</span>
                <span class="break-all font-mono">{{ b.message }}<span v-if="b.data" class="text-muted-foreground"> {{ JSON.stringify(b.data) }}</span></span>
              </li>
            </ol>
          </template>

          <template v-if="Object.keys(event.attributes).length || data.tags">
            <div class="mb-2 mt-6 flex items-center justify-between text-sm font-medium">Tags &amp; attributes <CopyButton :text="JSON.stringify({ ...data.tags, ...event.attributes }, null, 2)" /></div>
            <pre class="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-[11px]">{{ JSON.stringify({ ...data.tags, ...event.attributes }, null, 2) }}</pre>
          </template>
        </template>
      </section>

      <aside class="space-y-4">
        <section v-if="issue.data.value.stats.releases.length" class="rounded-xl border bg-card p-4 text-sm">
          <h2 class="mb-2 font-medium">Releases <span class="text-xs font-normal text-muted-foreground">· last 14 days</span></h2>
          <div v-for="r in issue.data.value.stats.releases" :key="r.release" class="flex justify-between py-0.5"><span class="truncate font-mono text-xs">{{ r.release }}</span><span class="tabular-nums">{{ formatNumber(r.count) }}</span></div>
        </section>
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
