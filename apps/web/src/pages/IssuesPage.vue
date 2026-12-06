<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useInfiniteQuery } from '@tanstack/vue-query';
import { refDebounced } from '@vueuse/core';
import { Bug, GitMerge, Search, X } from '@lucide/vue';
import { api, unwrap, type IssueStatus } from '@/lib/api';
import { useProjectSelection } from '@/composables/useProjectSelection';
import { useAuth } from '@/stores/auth';
import { formatCompact, formatNumber, timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import Sparkline from '@/components/app/Sparkline.vue';
import MergeIssuesDialog from '@/components/app/MergeIssuesDialog.vue';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const auth = useAuth();
const route = useRoute();
const router = useRouter();
const orgId = auth.currentOrg!.id;
const qs = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '');

const STATUSES: { value: IssueStatus | 'all'; label: string }[] = [
  { value: 'unresolved', label: 'Unresolved' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'ignored', label: 'Ignored' },
  { value: 'all', label: 'All' },
];
const status = ref<IssueStatus | 'all'>((qs('status') as IssueStatus) || 'unresolved');
const period = ref(qs('period') || '14d');
const sort = ref<'last_seen' | 'first_seen' | 'events'>((qs('sort') as 'last_seen') || 'last_seen');
const assignee = ref(qs('assignee') || 'any');
const search = ref(qs('q'));
const searchDebounced = refDebounced(search, 350);

const { projectId, projects } = useProjectSelection(orgId);
watch([projectId, status, period, sort, assignee, searchDebounced], () =>
  router.replace({
    query: {
      ...(projectId.value ? { project: projectId.value } : {}),
      status: status.value,
      period: period.value,
      sort: sort.value,
      ...(assignee.value !== 'any' ? { assignee: assignee.value } : {}),
      ...(searchDebounced.value ? { q: searchDebounced.value } : {}),
    },
  }),
);

const query = computed(() => ({
  ...(status.value !== 'all' ? { status: status.value } : {}),
  ...(period.value !== 'all' ? { period: period.value as '24h' } : {}),
  sort: sort.value,
  ...(assignee.value !== 'any' ? { assignee: assignee.value } : {}),
  ...(searchDebounced.value.trim() ? { q: searchDebounced.value.trim() } : {}),
}));
const issues = useInfiniteQuery({
  queryKey: ['issues', projectId, query],
  queryFn: ({ pageParam }) =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/issues', {
        params: { path: { projectId: projectId.value }, query: { ...query.value, limit: 50, ...(pageParam ? { cursor: pageParam } : {}) } },
      }),
    ),
  initialPageParam: '',
  getNextPageParam: (last) => last.nextCursor ?? undefined,
  enabled: () => !!projectId.value,
  refetchInterval: () => (document.hidden ? false : 30_000),
});
const rows = computed(() => issues.data.value?.pages.flatMap((p) => p.data) ?? []);
// Selection for merging (ADR 0043); cleared when the list changes.
const canManage = computed(() => auth.can('issue:manage'));
const selected = ref<string[]>([]);
watch([projectId, query], () => (selected.value = []));
const toggle = (id: string, on: boolean) => (selected.value = on ? [...selected.value, id] : selected.value.filter((x) => x !== id));
const selectedIssues = computed(() => rows.value.filter((i) => selected.value.includes(i.id)));
const merging = ref(false);
/** "Resolved in next release", "Ignored until …" (ADR 0043). */
function statusLabel(i: (typeof rows.value)[number]): string {
  if (i.status === 'resolved' && i.resolvedInNextRelease) return 'resolved in next release';
  if (i.status === 'ignored' && (i.ignoreUntil || i.ignoreUntilTimesSeen !== null)) return 'ignored for now';
  return i.status;
}
const levelClass: Record<string, string> = { fatal: 'bg-red-600', error: 'bg-red-500', warning: 'bg-amber-500' };
</script>

<template>
  <PageHeader title="Issues" description="Errors from your applications, grouped into issues." />

  <EmptyState v-if="projects.data.value && projects.data.value.data.length === 0" :icon="Bug" title="No projects" description="Create a project and send errors with an SDK." />
  <template v-else>
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <div class="flex rounded-lg border p-0.5" role="tablist" aria-label="Status">
        <button
          v-for="st in STATUSES"
          :key="st.value"
          role="tab"
          :aria-selected="status === st.value"
          class="rounded-md px-3 py-1 text-sm"
          :class="status === st.value ? 'bg-accent font-medium' : 'text-muted-foreground hover:text-foreground'"
          @click="status = st.value"
        >
          {{ st.label }}
        </button>
      </div>
      <Select v-model="period">
        <SelectTrigger class="w-36" aria-label="Seen in"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="24h">Last 24 hours</SelectItem><SelectItem value="7d">Last 7 days</SelectItem>
          <SelectItem value="14d">Last 14 days</SelectItem><SelectItem value="30d">Last 30 days</SelectItem><SelectItem value="all">Any time</SelectItem>
        </SelectContent>
      </Select>
      <Select v-model="assignee">
        <SelectTrigger class="w-36" aria-label="Assignee"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="any">Anyone</SelectItem><SelectItem value="me">Assigned to me</SelectItem><SelectItem value="none">Unassigned</SelectItem></SelectContent>
      </Select>
      <Select v-model="sort">
        <SelectTrigger class="w-36" aria-label="Sort"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="last_seen">Last seen</SelectItem><SelectItem value="first_seen">First seen</SelectItem><SelectItem value="events">Most events</SelectItem></SelectContent>
      </Select>
      <div class="relative min-w-56 flex-1">
        <Search class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input v-model="search" class="pl-8" placeholder="Search error type, message or location…" aria-label="Search issues" />
      </div>
    </div>

    <ErrorState v-if="issues.error.value" :error="issues.error.value" class="mb-3" />
    <div class="overflow-hidden rounded-xl border bg-card">
      <div v-if="selected.length" class="flex items-center gap-3 border-b bg-accent/40 px-4 py-2 text-sm" data-testid="issue-selection">
        <span class="font-medium">{{ selected.length }} selected</span>
        <Button size="sm" variant="outline" :disabled="selected.length < 2" :title="selected.length < 2 ? 'Select at least two issues to merge' : undefined" @click="merging = true">
          <GitMerge class="size-4" /> Merge…
        </Button>
        <Button size="sm" variant="ghost" class="ml-auto" @click="selected = []"><X class="size-4" /> Clear</Button>
      </div>
      <div class="grid grid-cols-[1fr_7rem_6rem_8rem] gap-4 border-b px-4 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground max-md:hidden">
        <span>Issue</span><span>Last 24 h</span><span class="text-right">Events</span><span>Assignee</span>
      </div>
      <p v-if="issues.isPending.value && projectId" class="p-8 text-center text-sm text-muted-foreground">Loading…</p>
      <p v-else-if="rows.length === 0" class="p-10 text-center text-sm text-muted-foreground">No issues match. 🎉</p>
      <RouterLink
        v-for="i in rows"
        :key="i.id"
        :to="`/issues/${i.id}`"
        class="grid grid-cols-[1fr_7rem_6rem_8rem] items-center gap-4 border-b px-4 py-3 last:border-b-0 hover:bg-accent/40 max-md:grid-cols-1 max-md:gap-1"
      >
        <div class="flex min-w-0 gap-3">
          <span v-if="canManage" class="-my-1 -ml-1 flex items-start p-1" @click.stop.prevent>
            <Checkbox
              :model-value="selected.includes(i.id)"
              :aria-label="`Select ${i.exceptionType}`"
              @update:model-value="(v) => toggle(i.id, v === true)"
            />
          </span>
          <span class="mt-1.5 size-2 shrink-0 rounded-full" :class="levelClass[i.level] ?? 'bg-red-500'" :title="i.level" />
          <div class="min-w-0">
            <div class="truncate font-medium">
              <span>{{ i.exceptionType }}</span>
              <span class="font-normal text-muted-foreground">{{ i.title.startsWith(i.exceptionType + ':') ? i.title.slice(i.exceptionType.length) : '' }}</span>
            </div>
            <div class="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
              <span v-if="i.culprit" class="truncate font-mono">{{ i.culprit }}</span>
              <span>{{ timeAgo(i.lastSeen) }} · first {{ timeAgo(i.firstSeen) }}</span>
              <span v-if="i.regressedAt && i.status === 'unresolved'" class="rounded bg-amber-500/15 px-1.5 text-amber-700 dark:text-amber-300">Regressed</span>
              <span v-if="i.status !== 'unresolved'" class="rounded bg-muted px-1.5 first-letter:uppercase">{{ statusLabel(i) }}</span>
              <span v-if="i.lastRelease">{{ i.lastRelease }}</span>
            </div>
          </div>
        </div>
        <Sparkline :values="i.hourly" :label="`Events per hour for ${i.exceptionType}`" />
        <span class="text-right tabular-nums" :title="formatNumber(i.timesSeen)">{{ formatCompact(i.timesSeen) }}</span>
        <span class="truncate text-sm text-muted-foreground">{{ i.assignee?.name ?? '—' }}</span>
      </RouterLink>
      <div v-if="issues.hasNextPage.value" class="border-t p-2 text-center">
        <Button variant="ghost" size="sm" :disabled="issues.isFetchingNextPage.value" @click="issues.fetchNextPage()">Load more</Button>
      </div>
    </div>
    <MergeIssuesDialog v-if="projectId" v-model:open="merging" :project-id="projectId" :issues="selectedIssues" @merged="selected = []" />
  </template>
</template>
