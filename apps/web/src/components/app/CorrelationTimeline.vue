<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { Activity, Bug, Cpu, Globe, ScrollText, Siren, Info } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';

/** Signals around an incident from every store (rule-based; correlated, not causal). */
const props = defineProps<{ orgId: string; incidentId: string; projectId: string; live: boolean }>();
const before = ref(30);

const q = useQuery({
  queryKey: ['incident-correlation', () => props.incidentId, before],
  queryFn: () =>
    unwrap(
      api.GET('/api/v1/organizations/{orgId}/incidents/{incidentId}/correlation', {
        params: { path: { orgId: props.orgId, incidentId: props.incidentId }, query: { beforeMin: before.value } },
      }),
    ),
  refetchInterval: () => (props.live && !document.hidden ? 30_000 : false),
});
const c = computed(() => q.data.value?.data);

const KIND = {
  incident: { icon: Siren, label: 'Incident', cls: 'text-red-500' },
  uptime: { icon: Globe, label: 'Uptime', cls: 'text-orange-500' },
  error: { icon: Bug, label: 'Errors', cls: 'text-rose-500' },
  log: { icon: ScrollText, label: 'Logs', cls: 'text-amber-600' },
  performance: { icon: Activity, label: 'Performance', cls: 'text-violet-500' },
  infrastructure: { icon: Cpu, label: 'Infrastructure', cls: 'text-sky-500' },
} as const;

type Item = NonNullable<typeof c.value>['items'][number];
function link(it: Item): string | Record<string, unknown> | null {
  const r = it.ref;
  if (!r) return null;
  if (r.type === 'issue') return `/issues/${r.id}`;
  if (r.type === 'monitor') return `/uptime/${props.projectId}/monitors/${r.id}`;
  if (r.type === 'host') return { path: '/infrastructure', query: { project: props.projectId } };
  if (r.type === 'log') return { path: '/logs', query: { project: props.projectId, range: '24h', severity: 'ERROR' } };
  if (r.type === 'trace') return `/traces/${r.id}`;
  return null;
}
const pct = (v: number) => `${(v * 100).toFixed(1)} %`;
const ms = (v: number | null) => (v === null ? '–' : `${Math.round(v)} ms`);
</script>

<template>
  <div class="rounded-xl border bg-card">
    <div class="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
      <h2 class="font-medium">Correlated signals</h2>
      <label class="flex items-center gap-2 text-xs text-muted-foreground">
        Look back
        <select v-model.number="before" class="rounded-md border bg-background px-2 py-1 text-xs" aria-label="Look back before the incident">
          <option :value="15">15 min</option>
          <option :value="30">30 min</option>
          <option :value="60">1 h</option>
          <option :value="120">2 h</option>
        </select>
      </label>
    </div>
    <p class="flex items-start gap-2 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
      <Info class="mt-px size-3.5 shrink-0" />
      Correlated, not causal: what changed in the same project around the incident, compared with the period just before.
    </p>
    <ErrorState v-if="q.error.value" :error="q.error.value" class="m-4" />
    <p v-else-if="!c" class="px-4 py-6 text-center text-sm text-muted-foreground">Loading signals…</p>
    <template v-else>
      <div class="grid grid-cols-2 gap-px border-b bg-border text-sm sm:grid-cols-4">
        <div class="bg-card px-4 py-2">
          <div class="text-xs text-muted-foreground">Error logs</div>
          <div>{{ c.signals.logs.errors }} <span class="text-xs text-muted-foreground">vs {{ c.signals.logs.baselineErrors }} before</span></div>
        </div>
        <div class="bg-card px-4 py-2">
          <div class="text-xs text-muted-foreground">New issues</div>
          <div>{{ c.signals.errors.newIssues }} <span class="text-xs text-muted-foreground">of {{ c.signals.errors.activeIssues.length }} active</span></div>
        </div>
        <div class="bg-card px-4 py-2">
          <div class="text-xs text-muted-foreground">p95 latency</div>
          <div>{{ ms(c.signals.performance.p95) }} <span class="text-xs text-muted-foreground">vs {{ ms(c.signals.performance.baselineP95) }}</span></div>
        </div>
        <div class="bg-card px-4 py-2">
          <div class="text-xs text-muted-foreground">Failed requests</div>
          <div>{{ pct(c.signals.performance.errorRate) }} <span class="text-xs text-muted-foreground">vs {{ pct(c.signals.performance.baselineErrorRate) }}</span></div>
        </div>
      </div>
      <p v-if="!c.items.length" class="px-4 py-6 text-center text-sm text-muted-foreground">No signals stood out in this window.</p>
      <ol class="px-4 py-2">
        <li v-for="(it, n) in c.items" :key="n" class="flex gap-3 py-1.5 text-sm">
          <component :is="KIND[it.kind].icon" class="mt-0.5 size-4 shrink-0" :class="KIND[it.kind].cls" :aria-label="KIND[it.kind].label" />
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-baseline gap-x-2">
              <RouterLink v-if="link(it)" :to="link(it)!" class="truncate hover:underline">{{ it.title }}</RouterLink>
              <span v-else class="truncate">{{ it.title }}</span>
              <span v-if="it.inScope && it.kind !== 'incident'" class="rounded bg-primary/10 px-1.5 text-[11px] text-primary">alert target</span>
            </div>
            <div v-if="it.detail" class="truncate text-xs text-muted-foreground" :title="it.detail">{{ it.detail }}</div>
            <div class="text-xs text-muted-foreground">{{ formatDateTime(it.ts) }} · <span :title="`Shown because: ${it.reason}`">{{ KIND[it.kind].label.toLowerCase() }}: {{ it.reason }}</span></div>
          </div>
        </li>
      </ol>
      <div class="border-t px-4 py-2 text-xs text-muted-foreground">
        Window {{ formatDateTime(c.window.from) }} – {{ formatDateTime(c.window.to) }}; baseline from {{ formatDateTime(c.window.baselineFrom) }}.
      </div>
    </template>
  </div>
</template>
