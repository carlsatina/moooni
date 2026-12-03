<script setup lang="ts">
/** Exception chain with stack frames (throwing frame first). Library frames are collapsed by default. */
import { computed, ref } from 'vue';

interface Frame { filename?: string; abs_path?: string; module?: string; function?: string; lineno?: number; colno?: number; in_app?: boolean; context_line?: string; pre_context?: string[]; post_context?: string[] }
interface Exception { type: string; value?: string; stacktrace?: { frames: Frame[] }; mechanism?: { type: string; handled?: boolean } }
const props = defineProps<{ exceptions: Exception[] }>();
const showAll = ref(false);

const chain = computed(() =>
  props.exceptions.map((e) => {
    const frames = [...(e.stacktrace?.frames ?? [])].reverse();
    const hasInApp = frames.some((f) => f.in_app);
    return { ...e, frames, hasInApp, hidden: hasInApp ? frames.filter((f) => !f.in_app).length : 0 };
  }),
);
const visible = (frames: Frame[], hasInApp: boolean) => (showAll.value || !hasInApp ? frames : frames.filter((f) => f.in_app));
</script>

<template>
  <div class="space-y-4">
    <div v-for="(e, i) in chain" :key="i">
      <div class="mb-2">
        <span v-if="i > 0" class="mr-1 text-xs text-muted-foreground">Caused by</span>
        <span class="font-mono text-sm font-semibold">{{ e.type }}</span>
        <span v-if="e.mechanism" class="ml-2 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
          {{ e.mechanism.type }}{{ e.mechanism.handled === false ? ' · unhandled' : '' }}
        </span>
        <p v-if="e.value" class="mt-1 whitespace-pre-wrap break-words font-mono text-sm">{{ e.value }}</p>
      </div>
      <p v-if="!e.frames.length" class="text-sm text-muted-foreground">No stack trace.</p>
      <ol v-else class="overflow-hidden rounded-lg border font-mono text-xs">
        <li v-for="(f, j) in visible(e.frames, e.hasInApp)" :key="j" class="border-b last:border-b-0" :class="f.in_app ? '' : 'bg-muted/40 text-muted-foreground'">
          <div class="flex flex-wrap gap-x-2 px-3 py-1.5">
            <span class="font-semibold" :class="f.in_app ? 'text-foreground' : ''">{{ f.function || '<anonymous>' }}</span>
            <span class="break-all">{{ f.module || f.filename || f.abs_path }}<template v-if="f.lineno">:{{ f.lineno }}<template v-if="f.colno">:{{ f.colno }}</template></template></span>
            <span v-if="f.in_app" class="rounded bg-primary/10 px-1 text-[10px] text-primary">in app</span>
          </div>
          <pre v-if="f.context_line" class="overflow-x-auto bg-muted/60 px-3 py-1 text-[11px]"><template v-for="(l, k) in f.pre_context ?? []" :key="`a${k}`"><span class="text-muted-foreground">{{ l }}</span>
</template><span class="font-semibold text-foreground">{{ f.context_line }}</span><template v-for="(l, k) in f.post_context ?? []" :key="`b${k}`">
<span class="text-muted-foreground">{{ l }}</span></template></pre>
        </li>
      </ol>
      <button v-if="e.hidden" class="mt-1 text-xs text-primary hover:underline" @click="showAll = !showAll">
        {{ showAll ? 'Hide' : 'Show' }} {{ e.hidden }} library frame{{ e.hidden === 1 ? '' : 's' }}
      </button>
    </div>
  </div>
</template>
