<script setup lang="ts">
/** One visit as a timeline: pages (with time spent), custom events and the errors the browser SDK reported in it. */
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { Bug, FileText, MousePointerClick } from '@lucide/vue';
import { api, unwrap, type SessionRow } from '@/lib/api';
import { countryFlag, countryName, formatDateTime, formatDuration } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import SessionAvatar from './SessionAvatar.vue';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';

const props = defineProps<{ projectId: string; sessionId: string | null; from: string; to: string; summary?: SessionRow | null }>();
const emit = defineEmits<{ close: [] }>();

const detail = useQuery({
  queryKey: ['analytics-session', () => props.projectId, () => props.sessionId, () => props.from, () => props.to],
  queryFn: ({ signal }) =>
    unwrap(
      api.GET('/api/v1/projects/{projectId}/analytics/sessions/{sessionId}', {
        params: { path: { projectId: props.projectId, sessionId: props.sessionId! }, query: { from: props.from, to: props.to } },
        signal,
      }),
    ),
  enabled: () => !!props.sessionId,
});

type Item =
  | { kind: 'page'; ts: string; path: string; title: string | null; referrer: string | null; staySec: number | null }
  | { kind: 'event'; ts: string; name: string; path: string; properties: [string, string][] }
  | { kind: 'error'; ts: string; title: string; issueId: string; level: string };

const items = computed<Item[]>(() => {
  const d = detail.data.value?.data;
  if (!d) return [];
  const t = (s: string) => Date.parse(s);
  const pages = d.events.filter((e) => e.type === 'pageview');
  const out: Item[] = [];
  for (const e of d.events) {
    if (e.type === 'pageview') {
      const nextPage = pages[pages.indexOf(e) + 1];
      out.push({ kind: 'page', ts: e.ts, path: e.path, title: e.title, referrer: e.referrer, staySec: nextPage ? Math.round((t(nextPage.ts) - t(e.ts)) / 1000) : null });
    } else {
      const props_ = Object.entries(e.properties ?? {}).slice(0, 8).map(([k, v]): [string, string] => [k, typeof v === 'string' ? v : JSON.stringify(v)]);
      out.push({ kind: 'event', ts: e.ts, name: e.name ?? '(unnamed)', path: e.path, properties: props_ });
    }
  }
  for (const x of d.errors) out.push({ kind: 'error', ts: x.ts, title: x.title, issueId: x.issueId, level: x.level });
  return out.sort((a, b) => t(a.ts) - t(b.ts));
});

const stats = computed(() => {
  const d = detail.data.value?.data;
  if (!d?.events.length) return null;
  const first = d.events[0]!.ts;
  const last = d.events.at(-1)!.ts;
  return {
    first,
    durationSec: Math.round((Date.parse(last) - Date.parse(first)) / 1000),
    pages: d.events.filter((e) => e.type === 'pageview').length,
    events: d.events.filter((e) => e.type === 'event').length,
    errors: d.errors.length,
  };
});
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
</script>

<template>
  <Dialog :open="!!sessionId" @update:open="(o) => !o && emit('close')">
    <DialogContent class="max-h-[85dvh] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <div class="flex items-center gap-3">
          <SessionAvatar v-if="sessionId" :id="sessionId" :size="40" />
          <div class="min-w-0">
            <DialogTitle>Session</DialogTitle>
            <DialogDescription>
              <template v-if="summary">
                <span aria-hidden="true">{{ countryFlag(summary.country) }}</span> {{ countryName(summary.country) }} · {{ summary.browser ?? 'Unknown browser' }} ·
                {{ summary.os ?? 'Unknown OS' }} · {{ summary.device ?? 'unknown device' }}
              </template>
              <template v-else>One visit: a browser tab until 30 minutes without activity.</template>
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <ErrorState v-if="detail.error.value" :error="detail.error.value" />
      <div v-else-if="detail.isPending.value" class="space-y-2"><Skeleton v-for="i in 5" :key="i" class="h-9 w-full" /></div>
      <template v-else-if="stats">
        <dl class="grid grid-cols-2 gap-3 rounded-lg border p-3 text-sm sm:grid-cols-5">
          <div><dt class="text-xs text-muted-foreground">Started</dt><dd class="font-medium">{{ formatDateTime(stats.first) }}</dd></div>
          <div><dt class="text-xs text-muted-foreground">Duration</dt><dd class="font-medium">{{ stats.durationSec ? formatDuration(stats.durationSec) : '–' }}</dd></div>
          <div><dt class="text-xs text-muted-foreground">Pages</dt><dd class="font-medium tabular-nums">{{ stats.pages }}</dd></div>
          <div><dt class="text-xs text-muted-foreground">Events</dt><dd class="font-medium tabular-nums">{{ stats.events }}</dd></div>
          <div><dt class="text-xs text-muted-foreground">Errors</dt><dd class="font-medium tabular-nums" :class="stats.errors ? 'text-destructive' : ''">{{ stats.errors }}</dd></div>
        </dl>

        <ol class="relative ml-3 border-l pl-5" aria-label="Session timeline" data-testid="session-timeline">
          <li v-for="(it, i) in items" :key="i" class="relative pb-4 last:pb-0">
            <span
              class="absolute top-0.5 -left-[31px] flex size-5 items-center justify-center rounded-full border bg-background"
              :class="it.kind === 'error' ? 'border-destructive/50 text-destructive' : it.kind === 'event' ? 'text-primary' : 'text-muted-foreground'"
              aria-hidden="true"
            >
              <Bug v-if="it.kind === 'error'" class="size-3" />
              <MousePointerClick v-else-if="it.kind === 'event'" class="size-3" />
              <FileText v-else class="size-3" />
            </span>
            <div class="flex items-baseline gap-2 text-xs text-muted-foreground">
              <span class="tabular-nums">{{ time(it.ts) }}</span>
              <span v-if="it.kind === 'page' && it.staySec !== null">· {{ it.staySec ? formatDuration(it.staySec) : 'under a second' }} on page</span>
              <span v-if="it.kind === 'page' && it.referrer && i === 0">· from {{ it.referrer }}</span>
            </div>
            <template v-if="it.kind === 'page'">
              <div class="font-mono text-sm break-all">{{ it.path }}</div>
              <div v-if="it.title" class="truncate text-xs text-muted-foreground">{{ it.title }}</div>
            </template>
            <template v-else-if="it.kind === 'event'">
              <div class="text-sm"><span class="font-medium">{{ it.name }}</span> <span class="font-mono text-xs text-muted-foreground">on {{ it.path }}</span></div>
              <div v-if="it.properties.length" class="mt-1 flex flex-wrap gap-1">
                <span v-for="[k, v] in it.properties" :key="k" class="rounded border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px]">{{ k }}: {{ v }}</span>
              </div>
            </template>
            <RouterLink v-else :to="`/issues/${it.issueId}`" class="block text-sm font-medium text-destructive hover:underline">
              {{ it.title }}
            </RouterLink>
          </li>
        </ol>
      </template>
    </DialogContent>
  </Dialog>
</template>
