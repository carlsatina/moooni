<script setup lang="ts">
/**
 * Breadcrumbs of an error event, newest first, the error itself on top. HTTP crumbs show method, URL, status and
 * duration; other data is shown as key = value and can be expanded.
 */
import { computed, ref, type Component } from 'vue';
import { AlertTriangle, ArrowRight, Circle, Globe, MousePointerClick, Server, Terminal } from '@lucide/vue';

interface Crumb { timestamp?: string; category?: string; level?: string; message?: string; data?: Record<string, unknown> }
const props = defineProps<{ crumbs: Crumb[]; errorTs?: string }>();

const LIMIT = 15;
const showAll = ref(false);
const open = ref(new Set<number>());
const toggle = (i: number) => {
  const next = new Set(open.value);
  if (next.has(i)) next.delete(i);
  else next.add(i);
  open.value = next;
};

const ICONS: Record<string, Component> = {
  http: Globe, 'http.server': Server, navigation: ArrowRight, 'ui.click': MousePointerClick, console: Terminal, error: AlertTriangle, log: Terminal,
};
const errTime = computed(() => (props.errorTs ? Date.parse(props.errorTs) : null));
/** "-1.2 s" before the error, or the clock time when there is no error time. */
function when(ts?: string): string {
  if (!ts) return '';
  const t = Date.parse(ts);
  if (Number.isNaN(t)) return '';
  if (errTime.value === null) return new Date(t).toLocaleTimeString();
  const d = (t - errTime.value) / 1000;
  if (Math.abs(d) < 60) return `${d > 0 ? '+' : ''}${d.toFixed(Math.abs(d) < 10 ? 1 : 0)} s`;
  const m = d / 60;
  return Math.abs(m) < 60 ? `${m > 0 ? '+' : ''}${m.toFixed(0)} min` : new Date(t).toLocaleTimeString();
}
const value = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

const rows = computed(() => {
  const all = [...props.crumbs].reverse().map((b, i) => {
    const cat = b.category ?? 'default';
    const data = { ...(b.data ?? {}) };
    let http: { method: string; url: string; status: number | null; ms: number | null } | null = null;
    if (cat === 'http' && b.message) {
      const m = /^([A-Z]+)\s+(.+)$/.exec(b.message);
      if (m) {
        const status = typeof data.status === 'number' ? data.status : typeof data.status_code === 'number' ? data.status_code : null;
        const ms = typeof data.duration_ms === 'number' ? data.duration_ms : null;
        delete data.status;
        delete data.status_code;
        delete data.duration_ms;
        http = { method: m[1]!, url: m[2]!, status, ms };
      }
    }
    const bad = b.level === 'error' || b.level === 'fatal' || (http !== null && (http.status === 0 || (http.status ?? 0) >= 400));
    return { i, b, cat, icon: ICONS[cat] ?? Circle, http, data: Object.entries(data), bad, warn: b.level === 'warning' || b.level === 'warn' };
  });
  return showAll.value ? all : all.slice(0, LIMIT);
});
</script>

<template>
  <ol class="overflow-hidden rounded-lg border text-xs" data-testid="breadcrumbs">
    <li
      v-for="r in rows"
      :key="r.i"
      class="grid grid-cols-[4rem_1.25rem_1fr] items-start gap-2 border-b px-3 py-1.5 last:border-b-0"
      :class="r.bad ? 'bg-red-500/5' : r.warn ? 'bg-amber-500/5' : ''"
    >
      <span class="pt-px text-right tabular-nums text-muted-foreground" :title="r.b.timestamp">{{ when(r.b.timestamp) }}</span>
      <component :is="r.icon" class="mt-0.5 size-3.5" :class="r.bad ? 'text-red-600 dark:text-red-400' : r.warn ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'" :aria-label="r.cat" />
      <div class="min-w-0">
        <div class="flex flex-wrap items-baseline gap-x-2">
          <span class="text-muted-foreground">{{ r.cat }}</span>
          <template v-if="r.http">
            <span class="font-mono font-medium">{{ r.http.method }}</span>
            <span class="min-w-0 break-all font-mono">{{ r.http.url }}</span>
            <span
              v-if="r.http.status !== null"
              class="rounded px-1 font-mono"
              :class="r.http.status === 0 || r.http.status >= 400 ? 'bg-red-500/15 text-red-700 dark:text-red-300' : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'"
            >{{ r.http.status === 0 ? 'failed' : r.http.status }}</span>
            <span v-if="r.http.ms !== null" class="tabular-nums text-muted-foreground">{{ r.http.ms }} ms</span>
          </template>
          <span v-else class="min-w-0 whitespace-pre-wrap break-all font-mono">{{ r.b.message }}</span>
        </div>
        <button v-if="r.data.length" type="button" class="mt-0.5 text-left text-muted-foreground hover:text-foreground" :aria-expanded="open.has(r.i)" @click="toggle(r.i)">
          <template v-if="!open.has(r.i)"><span v-for="[k, v] in r.data.slice(0, 4)" :key="k" class="mr-2 font-mono">{{ k }}={{ value(v).slice(0, 60) }}</span><span v-if="r.data.length > 4">…</span></template>
          <span v-else>Hide data</span>
        </button>
        <pre v-if="open.has(r.i)" class="mt-1 max-h-48 overflow-auto rounded bg-muted p-2 font-mono text-[11px]">{{ JSON.stringify(Object.fromEntries(r.data), null, 2) }}</pre>
      </div>
    </li>
  </ol>
  <button v-if="crumbs.length > LIMIT" type="button" class="mt-1 text-xs text-primary hover:underline" @click="showAll = !showAll">
    {{ showAll ? 'Show fewer' : `Show all ${crumbs.length} breadcrumbs` }}
  </button>
</template>
