<script setup lang="ts">
/** Exception chain with stack frames (throwing frame first). Library frames are collapsed by default. */
import { computed, ref } from 'vue';
import CopyButton from '@/components/app/CopyButton.vue';

interface Frame { filename?: string; abs_path?: string; module?: string; function?: string; lineno?: number; colno?: number; in_app?: boolean; context_line?: string; pre_context?: string[]; post_context?: string[] }
interface Exception { type: string; value?: string; stacktrace?: { frames: Frame[] }; mechanism?: { type: string; handled?: boolean } }
const props = defineProps<{ exceptions: Exception[] }>();
/** Exceptions (by index in the chain) whose library frames are shown. */
const expanded = ref(new Set<number>());
const toggle = (i: number) => {
  const next = new Set(expanded.value);
  if (next.has(i)) next.delete(i);
  else next.add(i);
  expanded.value = next;
};

const chain = computed(() =>
  props.exceptions.map((e) => {
    const frames = [...(e.stacktrace?.frames ?? [])].reverse();
    const hasInApp = frames.some((f) => f.in_app);
    return { ...e, frames, hasInApp, hidden: hasInApp ? frames.filter((f) => !f.in_app).length : 0 };
  }),
);
const visible = (i: number, frames: Frame[], hasInApp: boolean) => (expanded.value.has(i) || !hasInApp ? frames : frames.filter((f) => f.in_app));
const where = (f: Frame) => `${f.module || f.filename || f.abs_path || '?'}${f.lineno ? `:${f.lineno}${f.colno ? `:${f.colno}` : ''}` : ''}`;
/** The whole chain as plain text, throwing frame first (for pasting into an issue tracker or chat). */
const asText = computed(() =>
  chain.value
    .map((e, i) => `${i > 0 ? 'Caused by: ' : ''}${e.type}${e.value ? `: ${e.value}` : ''}\n${e.frames.map((f) => `    at ${f.function || '<anonymous>'} (${where(f)})`).join('\n')}`)
    .join('\n'),
);
</script>

<template>
  <div class="space-y-4">
    <div v-for="(e, i) in chain" :key="i">
      <div class="mb-2">
        <CopyButton v-if="i === 0 && chain.some((c) => c.frames.length)" :text="asText" class="float-right" aria-label="Copy stack trace as text" />
        <span v-if="i > 0" class="mr-1 text-xs text-muted-foreground">Caused by</span>
        <span class="font-mono text-sm font-semibold">{{ e.type }}</span>
        <span v-if="e.mechanism" class="ml-2 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          {{ e.mechanism.type }}{{ e.mechanism.handled === false ? ' · unhandled' : '' }}
        </span>
        <p v-if="e.value" class="mt-1 whitespace-pre-wrap break-words font-mono text-sm">{{ e.value }}</p>
      </div>
      <p v-if="!e.frames.length" class="text-sm text-muted-foreground">No stack trace.</p>
      <ol v-else class="overflow-hidden rounded-lg border font-mono text-xs">
        <li v-for="(f, j) in visible(i, e.frames, e.hasInApp)" :key="j" class="border-b last:border-b-0" :class="f.in_app ? '' : 'bg-muted/40 text-muted-foreground'">
          <div class="flex flex-wrap gap-x-2 px-3 py-1.5">
            <span class="font-semibold" :class="f.in_app ? 'text-foreground' : ''">{{ f.function || '<anonymous>' }}</span>
            <span class="break-all">{{ where(f) }}</span>
            <span v-if="f.in_app" class="rounded bg-primary/10 px-1 text-[10px] text-primary">in app</span>
          </div>
          <pre v-if="f.context_line" class="overflow-x-auto bg-muted/60 px-3 py-1 text-[11px]"><template v-for="(l, k) in f.pre_context ?? []" :key="`a${k}`"><span class="text-muted-foreground">{{ l }}</span>
</template><span class="font-semibold text-foreground">{{ f.context_line }}</span><template v-for="(l, k) in f.post_context ?? []" :key="`b${k}`">
<span class="text-muted-foreground">{{ l }}</span></template></pre>
        </li>
      </ol>
      <button v-if="e.hidden" class="mt-1 text-xs text-primary hover:underline" @click="toggle(i)">
        {{ expanded.has(i) ? 'Hide' : 'Show' }} {{ e.hidden }} library frame{{ e.hidden === 1 ? '' : 's' }}
      </button>
    </div>
  </div>
</template>
