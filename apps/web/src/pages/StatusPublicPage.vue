<script setup lang="ts">
/** Public status page (ADR 0045): no sign-in, no app shell. */
import { computed, watchEffect } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { AlertTriangle, CheckCircle2, CircleDashed, Wrench, XCircle } from '@lucide/vue';
import { api, unwrap, ApiError } from '@/lib/api';

const props = defineProps<{ slug: string }>();

const q = useQuery({
  queryKey: ['public-status', () => props.slug],
  queryFn: () => unwrap(api.GET('/api/v1/public/status/{slug}', { params: { path: { slug: props.slug } } })),
  refetchInterval: () => (document.hidden ? false : 60_000),
  retry: (n, err) => !(err instanceof ApiError && err.status === 404) && n < 2,
});
const d = computed(() => q.data.value ?? null);
const missing = computed(() => q.error.value instanceof ApiError && q.error.value.status === 404);
watchEffect(() => {
  if (d.value) document.title = d.value.title;
});

const OVERALL: Record<string, { text: string; cls: string; icon: typeof CheckCircle2 }> = {
  operational: { text: 'All systems operational', cls: 'bg-emerald-600 text-white', icon: CheckCircle2 },
  maintenance: { text: 'Scheduled maintenance in progress', cls: 'bg-sky-600 text-white', icon: Wrench },
  degraded: { text: 'Degraded performance', cls: 'bg-amber-500 text-black', icon: AlertTriangle },
  partial_outage: { text: 'Partial outage', cls: 'bg-orange-600 text-white', icon: AlertTriangle },
  major_outage: { text: 'Major outage', cls: 'bg-red-600 text-white', icon: XCircle },
};
const COMPONENT: Record<string, { text: string; cls: string }> = {
  operational: { text: 'Operational', cls: 'text-emerald-700 dark:text-emerald-400' },
  unknown: { text: 'No data', cls: 'text-muted-foreground' },
  maintenance: { text: 'Maintenance', cls: 'text-sky-700 dark:text-sky-400' },
  degraded: { text: 'Degraded performance', cls: 'text-amber-700 dark:text-amber-400' },
  partial_outage: { text: 'Partial outage', cls: 'text-orange-700 dark:text-orange-400' },
  major_outage: { text: 'Major outage', cls: 'text-red-700 dark:text-red-400' },
};
const STATUS: Record<string, string> = { investigating: 'Investigating', identified: 'Identified', monitoring: 'Monitoring', resolved: 'Resolved' };
const IMPACT: Record<string, string> = { none: 'Announcement', minor: 'Minor', major: 'Major', critical: 'Critical' };
const overall = computed(() => OVERALL[d.value?.status ?? 'operational'] ?? OVERALL.operational!);

const bar = (pct: number | null) =>
  pct === null ? 'bg-muted' : pct >= 100 ? 'bg-emerald-500' : pct >= 99 ? 'bg-amber-400' : pct >= 95 ? 'bg-orange-500' : 'bg-red-600';
const dur = (sec: number) => (sec < 60 ? `${sec} s` : sec < 3600 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`);
const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const dayTitle = (h: { day: string; uptimePct: number | null; downtimeSec: number }) =>
  `${dayLabel(h.day)}: ${h.uptimePct === null ? 'no data' : h.downtimeSec ? `${h.uptimePct.toFixed(2)} % up, down ${dur(h.downtimeSec)}` : 'no downtime'}`;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
</script>

<template>
  <div class="min-h-screen bg-background text-foreground">
    <main class="mx-auto max-w-3xl px-4 py-10">
      <div v-if="q.isPending.value" class="py-24 text-center text-sm text-muted-foreground">Loading…</div>
      <div v-else-if="missing" class="py-24 text-center">
        <CircleDashed class="mx-auto mb-3 size-8 text-muted-foreground" />
        <h1 class="text-lg font-semibold">Status page not found</h1>
        <p class="mt-1 text-sm text-muted-foreground">Check the address. The page may have been unpublished.</p>
      </div>
      <div v-else-if="!d" class="py-24 text-center text-sm text-muted-foreground" role="alert">The status could not be loaded. It will be retried shortly.</div>
      <template v-else>
        <header class="mb-6">
          <h1 class="text-2xl font-semibold">{{ d.title }}</h1>
          <p v-if="d.description" class="mt-1 whitespace-pre-line text-muted-foreground">{{ d.description }}</p>
        </header>

        <div class="flex items-center gap-3 rounded-xl px-5 py-4 text-lg font-medium" :class="overall.cls" data-testid="overall-status">
          <component :is="overall.icon" class="size-6 shrink-0" aria-hidden="true" />
          {{ overall.text }}
        </div>

        <section v-if="d.activeNotices.length" class="mt-6 space-y-3" aria-label="Current incidents">
          <article v-for="(n, i) in d.activeNotices" :key="i" class="rounded-xl border bg-card p-4" data-testid="active-notice">
            <h2 class="font-semibold">{{ n.title }}</h2>
            <p class="text-xs text-muted-foreground">
              {{ IMPACT[n.impact] }}<template v-if="n.components.length"> · {{ n.components.join(', ') }}</template>
            </p>
            <ol class="mt-3 space-y-2">
              <li v-for="(u, j) in n.updates" :key="j" class="text-sm">
                <span class="font-medium">{{ STATUS[u.status] ?? u.status }}</span> — <span class="whitespace-pre-line">{{ u.message }}</span>
                <div class="text-xs text-muted-foreground">{{ when(u.createdAt) }}</div>
              </li>
            </ol>
          </article>
        </section>

        <section v-if="d.maintenance.length" class="mt-6 space-y-2" aria-label="Maintenance">
          <div v-for="(m, i) in d.maintenance" :key="i" class="flex items-start gap-3 rounded-xl border bg-card p-4 text-sm" data-testid="maintenance">
            <Wrench class="mt-0.5 size-4 shrink-0 text-sky-600" aria-hidden="true" />
            <div>
              <div class="font-medium">{{ m.active ? 'In progress' : 'Scheduled' }}: {{ m.name }}</div>
              <div class="text-muted-foreground">
                {{ when(m.startsAt) }} – {{ when(m.endsAt) }}<template v-if="m.components.length"> · {{ m.components.join(', ') }}</template>
              </div>
            </div>
          </div>
        </section>

        <section class="mt-6 rounded-xl border bg-card" aria-label="Services">
          <p v-if="!d.components.length" class="p-6 text-center text-sm text-muted-foreground">No services are listed yet.</p>
          <div v-for="c in d.components" :key="c.name" class="border-b p-4 last:border-b-0" data-testid="component">
            <div class="flex items-baseline justify-between gap-3">
              <h3 class="font-medium">{{ c.name }}</h3>
              <span class="text-sm" :class="COMPONENT[c.status]?.cls">{{ COMPONENT[c.status]?.text ?? c.status }}</span>
            </div>
            <div class="mt-2 flex h-8 gap-px" role="img" :aria-label="`${c.name}: daily uptime over the last ${d.days} days`">
              <span v-for="h in c.history" :key="h.day" class="flex-1 rounded-[1px]" :class="bar(h.uptimePct)" :title="dayTitle(h)" />
            </div>
            <div class="mt-1 flex justify-between text-xs text-muted-foreground">
              <span>{{ d.days }} days ago</span>
              <span>{{ c.uptimePct === null ? 'No data' : `${c.uptimePct.toFixed(2)} % uptime` }}</span>
              <span>Today</span>
            </div>
          </div>
        </section>

        <section v-if="d.recentNotices.length" class="mt-8" aria-labelledby="past">
          <h2 id="past" class="mb-3 font-semibold">Past incidents (14 days)</h2>
          <article v-for="(n, i) in d.recentNotices" :key="i" class="border-b py-3 last:border-b-0" data-testid="past-notice">
            <h3 class="font-medium">{{ n.title }}</h3>
            <p class="text-xs text-muted-foreground">{{ when(n.createdAt) }} – {{ n.resolvedAt ? when(n.resolvedAt) : '' }}<template v-if="n.components.length"> · {{ n.components.join(', ') }}</template></p>
            <p v-if="n.updates[0]" class="mt-1 whitespace-pre-line text-sm text-muted-foreground">{{ n.updates[0].message }}</p>
          </article>
        </section>

        <footer class="mt-10 flex justify-between text-xs text-muted-foreground">
          <span>Updated {{ when(d.generatedAt) }}</span>
          <span v-if="d.poweredBy">Powered by {{ d.poweredBy }}</span>
        </footer>
      </template>
    </main>
  </div>
</template>
