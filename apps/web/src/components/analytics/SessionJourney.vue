<script setup lang="ts">
/**
 * The visit an error happened in (ADR 0042): pages and custom events before it, the error in place, and what the
 * visitor did next. Hidden when the event has no analytics session (no browser analytics, or sessions turned off).
 */
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { Bug, FileText, LogOut, MousePointerClick } from '@lucide/vue';
import { api, unwrap, type SessionDetail } from '@/lib/api';
import { formatDuration } from '@/lib/format';
import { useAuth } from '@/stores/auth';
import { Skeleton } from '@/components/ui/skeleton';

const props = defineProps<{ projectId: string; sessionId: string; eventId: string; ts: string }>();
const auth = useAuth();
const BEFORE = 10;
const AFTER = 5;
const DAY = 86_400_000;

const enabled = computed(() => auth.currentOrg?.analyticsSessions !== false);
const detail = useQuery({
  queryKey: ['analytics-session', () => props.projectId, () => props.sessionId, 'journey', () => props.ts],
  queryFn: ({ signal }) => {
    const t = Date.parse(props.ts);
    return unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/sessions/{sessionId}', {
        params: {
          path: { projectId: props.projectId, sessionId: props.sessionId },
          query: { from: new Date(t - DAY).toISOString(), to: new Date(Math.min(t + DAY, Date.now())).toISOString() },
        },
        signal,
      }),
    );
  },
  enabled,
  retry: false, // 404: this error's session has no page views (an app without browser analytics)
});

type Step =
  | { kind: 'page'; ts: string; path: string; title: string | null; referrer: string | null; first: boolean }
  | { kind: 'event'; ts: string; name: string; path: string }
  | { kind: 'error'; ts: string; title: string; issueId: string; current: boolean };

const steps = computed<Step[]>(() => {
  const d: SessionDetail | undefined = detail.data.value?.data;
  if (!d) return [];
  const out: Step[] = d.events.map((e, i) =>
    e.type === 'pageview'
      ? { kind: 'page', ts: e.ts, path: e.path, title: e.title, referrer: e.referrer, first: i === 0 }
      : { kind: 'event', ts: e.ts, name: e.name ?? '(unnamed)', path: e.path },
  );
  for (const x of d.errors) out.push({ kind: 'error', ts: x.ts, title: x.title, issueId: x.issueId, current: x.eventId === props.eventId });
  // The error being viewed, also when the session's error list does not include it (other storage mode).
  if (!d.errors.some((x) => x.eventId === props.eventId)) out.push({ kind: 'error', ts: props.ts, title: 'This error', issueId: '', current: true });
  // Stable: at equal times, what the visitor did comes before the error it caused.
  return out.map((s, i) => [s, i] as const).sort(([a, i], [b, j]) => Date.parse(a.ts) - Date.parse(b.ts) || (a.kind === 'error' ? 1 : 0) - (b.kind === 'error' ? 1 : 0) || i - j).map(([s]) => s);
});
const at = computed(() => steps.value.findIndex((s) => s.kind === 'error' && s.current));
const shown = computed(() => steps.value.slice(Math.max(0, at.value - BEFORE), at.value + AFTER + 1));
const hiddenBefore = computed(() => Math.max(0, at.value - BEFORE));
const hiddenAfter = computed(() => Math.max(0, steps.value.length - (at.value + AFTER + 1)));
/** Nothing the visitor did after the error: the visit (as far as analytics knows) ended there. */
const endedHere = computed(() => at.value >= 0 && !steps.value.slice(at.value + 1).some((s) => s.kind !== 'error'));

function offset(ts: string): string {
  const d = Math.round((Date.parse(ts) - Date.parse(props.ts)) / 1000);
  if (d === 0) return '0s';
  return `${d < 0 ? '−' : '+'}${formatDuration(Math.abs(d))}`;
}
const sessionLink = computed(() => {
  const age = Date.now() - Date.parse(props.ts);
  const range = age < 7 * DAY ? '7d' : age < 30 * DAY ? '30d' : age < 90 * DAY ? '90d' : '12mo';
  return { path: '/analytics/sessions', query: { project: props.projectId, range, session: props.sessionId } };
});
</script>

<template>
  <template v-if="enabled && !detail.error.value">
    <div class="mb-2 mt-6 flex items-center justify-between gap-2">
      <h3 class="text-sm font-medium">Journey</h3>
      <RouterLink v-if="detail.data.value" :to="sessionLink" class="text-xs text-primary hover:underline">Open full session →</RouterLink>
    </div>
    <Skeleton v-if="detail.isPending.value" class="h-24 w-full" />
    <ol v-else class="overflow-hidden rounded-lg border text-xs" aria-label="Journey" data-testid="journey">
      <li v-if="hiddenBefore" class="border-b px-3 py-1.5 text-muted-foreground">{{ hiddenBefore }} earlier {{ hiddenBefore === 1 ? 'step' : 'steps' }}</li>
      <li
        v-for="(s, i) in shown"
        :key="i"
        class="grid grid-cols-[4.5rem_1.25rem_1fr] items-start gap-2 border-b px-3 py-1.5 last:border-b-0"
        :class="s.kind === 'error' && s.current ? 'bg-red-500/10 font-medium' : ''"
        :data-current="s.kind === 'error' && s.current ? 'true' : undefined"
      >
        <span class="tabular-nums text-muted-foreground" :title="new Date(s.ts).toLocaleString()">{{ offset(s.ts) }}</span>
        <Bug v-if="s.kind === 'error'" class="mt-px size-3.5 text-destructive" aria-hidden="true" />
        <MousePointerClick v-else-if="s.kind === 'event'" class="mt-px size-3.5 text-primary" aria-hidden="true" />
        <FileText v-else class="mt-px size-3.5 text-muted-foreground" aria-hidden="true" />
        <span class="min-w-0 break-all">
          <template v-if="s.kind === 'page'">
            <span class="font-mono">{{ s.path }}</span>
            <span v-if="s.first && s.referrer" class="text-muted-foreground"> · from {{ s.referrer }}</span>
            <span v-else-if="s.first" class="text-muted-foreground"> · landed</span>
          </template>
          <template v-else-if="s.kind === 'event'">{{ s.name }} <span class="font-mono text-muted-foreground">on {{ s.path }}</span></template>
          <template v-else-if="s.current"><span class="text-destructive">This error</span></template>
          <RouterLink v-else :to="`/issues/${s.issueId}`" class="text-destructive hover:underline">{{ s.title }}</RouterLink>
        </span>
      </li>
      <li v-if="hiddenAfter" class="border-t px-3 py-1.5 text-muted-foreground">{{ hiddenAfter }} later {{ hiddenAfter === 1 ? 'step' : 'steps' }}</li>
      <li v-else-if="endedHere" class="flex items-center gap-2 border-t px-3 py-1.5 text-muted-foreground" data-testid="journey-ended">
        <LogOut class="size-3.5" aria-hidden="true" /> No activity after this error: the visit ended here.
      </li>
    </ol>
  </template>
</template>
