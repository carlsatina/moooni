<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { ArrowLeft, ChevronDown, ChevronRight } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime, formatMs } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import CopyButton from '@/components/app/CopyButton.vue';

const props = defineProps<{ traceId: string }>();
const auth = useAuth();
const router = useRouter();
const orgId = auth.currentOrg!.id;

const trace = useQuery({
  queryKey: ['trace', orgId, () => props.traceId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/traces/{traceId}', { params: { path: { orgId, traceId: props.traceId } } })),
});
type TraceData = NonNullable<typeof trace.data.value>['data'];
type Tx = TraceData['transactions'][number];
type Sp = TraceData['spans'][number];

interface Node {
  id: string;
  kind: 'transaction' | 'span';
  parent: string | null;
  start: number;
  duration: number;
  op: string;
  label: string;
  status: string | null;
  tx?: Tx;
  span?: Sp;
  /** Owning transaction (its service) — for spans, the segment they were recorded in. */
  owner: Tx;
  children: Node[];
}

const nodes = computed(() => {
  const t = trace.data.value?.data;
  if (!t) return { roots: [] as Node[], byId: new Map<string, Node>() };
  const byId = new Map<string, Node>();
  const txById = new Map(t.transactions.map((x) => [x.spanId, x]));
  for (const x of t.transactions)
    byId.set(x.spanId, { id: x.spanId, kind: 'transaction', parent: x.parentSpanId, start: Date.parse(x.ts), duration: x.durationMs, op: x.op, label: x.name, status: x.status, tx: x, owner: x, children: [] });
  for (const sp of t.spans) {
    const owner = txById.get(sp.transactionSpanId);
    if (!owner || byId.has(sp.spanId)) continue;
    byId.set(sp.spanId, { id: sp.spanId, kind: 'span', parent: sp.parentSpanId, start: Date.parse(sp.ts), duration: sp.durationMs, op: sp.op, label: sp.description ?? sp.op, status: sp.status, span: sp, owner, children: [] });
  }
  const roots: Node[] = [];
  for (const n of byId.values()) {
    // A span whose parent is unknown hangs under its own transaction; a transaction without a known parent is a root.
    const parent = n.parent ? byId.get(n.parent) : undefined;
    const fallback = n.kind === 'span' ? byId.get(n.owner.spanId) : undefined;
    const p = parent && parent !== n ? parent : fallback;
    if (p) p.children.push(n);
    else roots.push(n);
  }
  const sort = (list: Node[]) => {
    list.sort((a, b) => a.start - b.start);
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return { roots, byId };
});

const collapsed = ref(new Set<string>());
const toggle = (id: string) => {
  const s = new Set(collapsed.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  collapsed.value = s;
};
const rows = computed(() => {
  const out: { node: Node; depth: number }[] = [];
  const walk = (list: Node[], depth: number) => {
    for (const n of list) {
      out.push({ node: n, depth });
      if (!collapsed.value.has(n.id)) walk(n.children, depth + 1);
    }
  };
  walk(nodes.value.roots, 0);
  return out;
});
const t0 = computed(() => (trace.data.value ? Date.parse(trace.data.value.data.start) : 0));
const total = computed(() => Math.max(1, trace.data.value?.data.durationMs ?? 1));
const bar = (n: Node) => ({ left: `${((n.start - t0.value) / total.value) * 100}%`, width: `${Math.max(0.3, (n.duration / total.value) * 100)}%` });
const ends = (n: Node) => Math.min(1, (n.start - t0.value + n.duration) / total.value);
const services = computed(() => {
  const seen = new Map<string, number>();
  for (const x of trace.data.value?.data.transactions ?? []) {
    const k = svc(x);
    if (!seen.has(k)) seen.set(k, seen.size);
  }
  return seen;
});
const svc = (x: Tx) => x.applicationName ?? x.service ?? x.projectName;
const PALETTE = ['bg-indigo-500', 'bg-teal-500', 'bg-orange-500', 'bg-fuchsia-500', 'bg-lime-600', 'bg-cyan-600'];
const color = (n: Node) => (n.status && n.status !== 'ok' ? 'bg-red-500' : PALETTE[(services.value.get(svc(n.owner)) ?? 0) % PALETTE.length]);
const ticks = computed(() => [0, 0.25, 0.5, 0.75, 1].map((f) => ({ left: `${f * 100}%`, label: formatMs(total.value * f) })));

const selected = ref<string | null>(null);
const sel = computed(() => (selected.value ? nodes.value.byId.get(selected.value) : undefined));
const root = computed(() => nodes.value.roots[0]);
const back = () => (window.history.length > 1 ? router.back() : router.push('/performance'));
const measurementList = (m: Tx['measurements']) =>
  (Object.entries(m) as [string, number | null][]).filter(([, v]) => v !== null).map(([k, v]) => ({ k: k.toUpperCase(), v: k === 'cls' ? v!.toFixed(3) : formatMs(v) }));
</script>

<template>
  <button class="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground" @click="back"><ArrowLeft class="size-4" /> Back</button>
  <PageHeader :title="root ? root.label : 'Trace'" :description="`Trace ${traceId}`">
    <template #actions><CopyButton :text="traceId" label="Copy trace id" /></template>
  </PageHeader>
  <ErrorState v-if="trace.error.value" :error="trace.error.value" class="mb-3" />
  <div v-else-if="trace.isPending.value" class="rounded-xl border bg-card p-8 text-center text-sm text-muted-foreground">Loading…</div>

  <template v-else-if="trace.data.value">
    <div class="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
      <span><span class="text-muted-foreground">Started</span> {{ formatDateTime(trace.data.value.data.start) }}</span>
      <span><span class="text-muted-foreground">Duration</span> <span class="font-medium tabular-nums">{{ formatMs(trace.data.value.data.durationMs) }}</span></span>
      <span><span class="text-muted-foreground">Segments</span> {{ trace.data.value.data.transactions.length }}</span>
      <span><span class="text-muted-foreground">Spans</span> {{ trace.data.value.data.spans.length }}</span>
      <span class="flex flex-wrap items-center gap-3">
        <span v-for="[name, i] in services" :key="name" class="inline-flex items-center gap-1.5"><span class="size-2.5 rounded-sm" :class="PALETTE[i % PALETTE.length]" />{{ name }}</span>
      </span>
    </div>

    <div class="grid gap-4" :class="sel ? '2xl:grid-cols-[1fr_22rem]' : ''">
      <div class="overflow-x-auto rounded-xl border bg-card" data-testid="waterfall">
        <div class="grid min-w-[40rem] grid-cols-[minmax(16rem,2fr)_3fr] border-b text-xs text-muted-foreground">
          <div class="px-3 py-2">Operation</div>
          <div class="relative h-8">
            <span v-for="t in ticks" :key="t.left" class="absolute top-2 -translate-x-1/2 whitespace-nowrap tabular-nums first:translate-x-0 last:-translate-x-full" :style="{ left: t.left }">{{ t.label }}</span>
          </div>
        </div>
        <div
          v-for="{ node: n, depth } in rows"
          :key="n.id"
          class="grid min-w-[40rem] cursor-pointer grid-cols-[minmax(16rem,2fr)_3fr] border-b text-sm last:border-b-0 hover:bg-accent/40"
          :class="{ 'bg-accent/60': selected === n.id, 'font-medium': n.kind === 'transaction' }"
          data-testid="waterfall-row"
          @click="selected = selected === n.id ? null : n.id"
        >
          <div class="flex min-w-0 items-center gap-1 py-1.5 pr-2" :style="{ paddingLeft: `${0.5 + depth * 1}rem` }">
            <button v-if="n.children.length" class="shrink-0 text-muted-foreground" :aria-label="collapsed.has(n.id) ? 'Expand' : 'Collapse'" @click.stop="toggle(n.id)">
              <ChevronRight v-if="collapsed.has(n.id)" class="size-3.5" /><ChevronDown v-else class="size-3.5" />
            </button>
            <span v-else class="w-3.5 shrink-0" />
            <span class="shrink-0 rounded bg-muted px-1 text-[11px] text-muted-foreground">{{ n.op }}</span>
            <span class="truncate" :title="n.label">{{ n.label }}</span>
          </div>
          <div class="relative mx-2 my-1.5">
            <div class="absolute inset-y-0 rounded-sm" :class="[color(n), n.kind === 'span' ? 'opacity-70' : '']" :style="bar(n)" />
            <!-- Bars that reach the right edge carry their label inside. -->
            <span v-if="ends(n) > 0.85" class="absolute top-0 pr-1.5 text-xs font-medium tabular-nums text-white" :style="{ right: `${(1 - ends(n)) * 100}%` }">{{ formatMs(n.duration) }}</span>
            <span v-else class="absolute top-0 pl-1 text-xs tabular-nums text-muted-foreground" :style="{ left: `calc(${bar(n).left} + ${bar(n).width})` }">{{ formatMs(n.duration) }}</span>
          </div>
        </div>
      </div>

      <aside v-if="sel" class="h-fit rounded-xl border bg-card p-4 text-sm" data-testid="span-detail">
        <div class="mb-1 text-xs uppercase tracking-wide text-muted-foreground">{{ sel.kind }} · {{ sel.op }}</div>
        <h3 class="mb-3 break-all font-semibold">{{ sel.label }}</h3>
        <dl class="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1.5">
          <dt class="text-muted-foreground">Duration</dt><dd class="tabular-nums">{{ formatMs(sel.duration) }}</dd>
          <dt class="text-muted-foreground">Starts at</dt><dd class="tabular-nums">+{{ formatMs(sel.start - t0) }}</dd>
          <dt class="text-muted-foreground">Status</dt><dd :class="sel.status && sel.status !== 'ok' ? 'text-red-600 dark:text-red-400' : ''">{{ sel.status ?? '—' }}</dd>
          <dt class="text-muted-foreground">Service</dt><dd>{{ svc(sel.owner) }}</dd>
          <template v-if="sel.tx">
            <dt class="text-muted-foreground">Project</dt><dd>{{ sel.tx.projectName }}</dd>
            <dt class="text-muted-foreground">Environment</dt><dd>{{ sel.tx.environment }}</dd>
            <template v-if="sel.tx.release"><dt class="text-muted-foreground">Release</dt><dd class="break-all">{{ sel.tx.release }}</dd></template>
            <template v-if="sel.tx.httpStatus"><dt class="text-muted-foreground">HTTP</dt><dd>{{ sel.tx.httpMethod }} → {{ sel.tx.httpStatus }}</dd></template>
            <template v-for="m in measurementList(sel.tx.measurements)" :key="m.k"><dt class="text-muted-foreground">{{ m.k }}</dt><dd class="tabular-nums">{{ m.v }}</dd></template>
          </template>
          <template v-if="sel.span?.data">
            <template v-for="(v, k) in sel.span.data" :key="k"><dt class="truncate text-muted-foreground" :title="String(k)">{{ k }}</dt><dd class="break-all">{{ v }}</dd></template>
          </template>
          <dt class="text-muted-foreground">Span id</dt><dd class="font-mono text-xs">{{ sel.id }}</dd>
        </dl>
        <RouterLink
          v-if="sel.tx"
          :to="{ path: `/performance/${sel.tx.projectId}/transaction`, query: { name: sel.tx.name } }"
          class="mt-4 inline-block text-sm text-primary hover:underline"
        >All “{{ sel.tx.name }}” transactions →</RouterLink>
      </aside>
    </div>
  </template>
</template>
