<script setup lang="ts">
/** Ownership rules of a project (ADR 0044): the first rule matching a new issue assigns it. */
import { ref, watch } from 'vue';
import { useMutation, useQuery } from '@tanstack/vue-query';
import { ArrowDown, ArrowUp, Plus, Trash2 } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import ErrorState from '@/components/app/ErrorState.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

type MatchOn = 'path' | 'url' | 'type' | 'service';
interface Rule { matchOn: MatchOn; pattern: string; assigneeId: string }

const props = defineProps<{ projectId: string }>();
const auth = useAuth();
const orgId = auth.currentOrg!.id;

const MATCH: { value: MatchOn; label: string; placeholder: string }[] = [
  { value: 'path', label: 'File path', placeholder: 'src/payments/**' },
  { value: 'url', label: 'URL', placeholder: '/checkout/*' },
  { value: 'type', label: 'Error type', placeholder: '*TimeoutError' },
  { value: 'service', label: 'Service', placeholder: 'billing-*' },
];

const current = useQuery({
  queryKey: ['issue-owners', () => props.projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/issue-owners', { params: { path: { projectId: props.projectId } } })),
});
const members = useQuery({
  queryKey: ['members', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/members', { params: { path: { orgId } } })),
});

const rules = ref<Rule[]>([]);
const saved = ref(false);
watch(
  () => current.data.value,
  (d) => {
    if (d) rules.value = d.data.map(({ matchOn, pattern, assigneeId }) => ({ matchOn, pattern, assigneeId }));
  },
  { immediate: true },
);
function add() {
  rules.value.push({ matchOn: 'path', pattern: '', assigneeId: members.data.value?.data[0]?.userId ?? '' });
  saved.value = false;
}
function move(i: number, d: -1 | 1) {
  const r = rules.value;
  [r[i], r[i + d]] = [r[i + d]!, r[i]!];
  saved.value = false;
}
const save = useMutation({
  mutationFn: () =>
    unwrap(
      api.PUT('/api/v1/projects/{projectId}/issue-owners', {
        params: { path: { projectId: props.projectId } },
        body: { rules: rules.value.filter((r) => r.pattern.trim()) },
      }),
    ),
  onSuccess: (d) => {
    rules.value = d.data.map(({ matchOn, pattern, assigneeId }) => ({ matchOn, pattern, assigneeId }));
    saved.value = true;
  },
});
</script>

<template>
  <section class="max-w-3xl rounded-xl border bg-card p-4" aria-labelledby="owners-title">
    <h2 id="owners-title" class="font-medium">Issue owners</h2>
    <p class="mt-1 text-sm text-muted-foreground">
      New issues are assigned to the person of the first matching rule. A pattern without <code>*</code> matches anywhere;
      <code>*</code> matches within one folder, <code>**</code> across folders.
    </p>
    <ErrorState v-if="current.error.value" :error="current.error.value" class="mt-3" />
    <form v-else class="mt-4 space-y-2" @submit.prevent="save.mutate()">
      <p v-if="!rules.length" class="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">No rules: new issues stay unassigned.</p>
      <div v-for="(r, i) in rules" :key="i" class="flex flex-wrap items-center gap-2" data-testid="owner-rule">
        <span class="w-5 text-right text-xs tabular-nums text-muted-foreground">{{ i + 1 }}</span>
        <Select v-model="r.matchOn" @update:model-value="saved = false">
          <SelectTrigger class="w-32" :aria-label="`Rule ${i + 1}: match on`"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem v-for="m in MATCH" :key="m.value" :value="m.value">{{ m.label }}</SelectItem></SelectContent>
        </Select>
        <Input
          v-model="r.pattern"
          class="min-w-40 flex-1 font-mono"
          maxlength="200"
          :placeholder="MATCH.find((m) => m.value === r.matchOn)?.placeholder"
          :aria-label="`Rule ${i + 1}: pattern`"
          @input="saved = false"
        />
        <span class="text-sm text-muted-foreground">→</span>
        <Select v-model="r.assigneeId" @update:model-value="saved = false">
          <SelectTrigger class="w-44" :aria-label="`Rule ${i + 1}: assign to`"><SelectValue placeholder="Assign to" /></SelectTrigger>
          <SelectContent><SelectItem v-for="m in members.data.value?.data ?? []" :key="m.userId" :value="m.userId">{{ m.name }}</SelectItem></SelectContent>
        </Select>
        <div class="flex">
          <Button type="button" variant="ghost" size="icon" :disabled="i === 0" :aria-label="`Move rule ${i + 1} up`" @click="move(i, -1)"><ArrowUp class="size-4" /></Button>
          <Button type="button" variant="ghost" size="icon" :disabled="i === rules.length - 1" :aria-label="`Move rule ${i + 1} down`" @click="move(i, 1)"><ArrowDown class="size-4" /></Button>
          <Button type="button" variant="ghost" size="icon" :aria-label="`Remove rule ${i + 1}`" @click="rules.splice(i, 1); saved = false"><Trash2 class="size-4" /></Button>
        </div>
      </div>
      <ErrorState v-if="save.error.value" :error="save.error.value" />
      <div class="flex items-center gap-2 pt-2">
        <Button type="button" variant="outline" size="sm" :disabled="rules.length >= 50" @click="add"><Plus class="size-4" /> Add rule</Button>
        <Button type="submit" size="sm" :disabled="save.isPending.value || rules.some((r) => r.pattern.trim() && !r.assigneeId)">Save rules</Button>
        <span v-if="saved" class="text-sm text-success" role="status">Saved. Applies to new issues.</span>
      </div>
    </form>
  </section>
</template>
