<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import ErrorState from '@/components/app/ErrorState.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

/** Retention overrides of an organization or a project (ADR 0027): they can only shorten the platform retention. */
const props = defineProps<{ scope: 'organization' | 'project'; id: string; editable: boolean }>();
const CATEGORIES = [
  ['logs', 'Logs'],
  ['errors', 'Errors and issues'],
  ['traces', 'Traces'],
  ['metrics', 'Infrastructure metrics'],
  ['analytics', 'Analytics events'],
  ['uptime', 'Uptime check results'],
] as const;
type Category = (typeof CATEGORIES)[number][0];

const qc = useQueryClient();
const key = computed(() => ['retention', props.scope, props.id]);
const fetchIt = () =>
  props.scope === 'organization'
    ? unwrap(api.GET('/api/v1/organizations/{orgId}/retention', { params: { path: { orgId: props.id } } }))
    : unwrap(api.GET('/api/v1/projects/{projectId}/retention', { params: { path: { projectId: props.id } } }));
const q = useQuery({ queryKey: key, queryFn: fetchIt });
const r = computed(() => q.data.value?.data);
const own = computed<Partial<Record<Category, number>>>(() => (props.scope === 'organization' ? r.value?.organization : r.value?.project) ?? {});
const inherited = (c: Category) => (props.scope === 'project' ? (r.value?.organization[c] ?? r.value?.platform[c]) : r.value?.platform[c]) ?? 0;

const form = reactive<Record<Category, string>>({ logs: '', errors: '', traces: '', metrics: '', analytics: '', uptime: '' });
watch(own, (o) => {
  for (const [c] of CATEGORIES) form[c] = o[c] === undefined ? '' : String(o[c]);
}, { immediate: true });

const invalid = (c: Category) => {
  const v = form[c].trim();
  return v !== '' && (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > (r.value?.platform[c] ?? 0));
};
const anyInvalid = computed(() => CATEGORIES.some(([c]) => invalid(c)));
const body = () => Object.fromEntries(CATEGORIES.filter(([c]) => form[c].trim() !== '').map(([c]) => [c, Number(form[c])]));
const effectiveOf = (c: Category) => Math.min(r.value?.platform[c] ?? 0, form[c].trim() ? Number(form[c]) : inherited(c));
/** Categories whose data the change will delete (effective retention gets shorter). */
const shortened = computed(() => CATEGORIES.filter(([c]) => r.value && !invalid(c) && effectiveOf(c) < r.value.effective[c]).map(([, label]) => label));

async function save() {
  if (props.scope === 'organization')
    await unwrap(api.PUT('/api/v1/organizations/{orgId}/retention', { params: { path: { orgId: props.id } }, body: body() }));
  else await unwrap(api.PUT('/api/v1/projects/{projectId}/retention', { params: { path: { projectId: props.id } }, body: body() }));
  await qc.invalidateQueries({ queryKey: ['retention'] });
}
</script>

<template>
  <section class="rounded-xl border bg-card p-5 lg:col-span-2" aria-labelledby="retention-title">
    <h2 id="retention-title" class="font-semibold">Data retention</h2>
    <p class="mt-1 text-sm text-muted-foreground">
      How long raw data is kept, in days. You can shorten the platform limit, not extend it.
      {{ scope === 'project' ? 'Empty fields follow the organization.' : 'Empty fields follow the platform; projects can set their own.' }}
    </p>
    <ErrorState v-if="q.error.value" :error="q.error.value" class="mt-3" />
    <form v-else-if="r" class="mt-3" @submit.prevent>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Data</TableHead>
            <TableHead class="text-right">Platform limit</TableHead>
            <TableHead class="w-40">{{ scope === 'project' ? 'Project setting' : 'Organization setting' }}</TableHead>
            <TableHead class="text-right">Kept for</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-for="[c, label] in CATEGORIES" :key="c">
            <TableCell><label :for="`ret-${c}`">{{ label }}</label></TableCell>
            <TableCell class="text-right tabular-nums">{{ r.platform[c] }}</TableCell>
            <TableCell>
              <Input :id="`ret-${c}`" v-model="form[c]" inputmode="numeric" class="h-8" :placeholder="String(inherited(c))" :disabled="!editable" :aria-invalid="invalid(c)" />
            </TableCell>
            <TableCell class="text-right tabular-nums">{{ invalid(c) ? '—' : `${effectiveOf(c)} days` }}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <p v-if="anyInvalid" class="mt-2 text-xs text-destructive">Enter whole days from 1 up to the platform limit.</p>
      <div v-if="editable" class="mt-3">
        <ConfirmDialog
          v-if="shortened.length"
          title="Delete older data?"
          :description="`Shorter retention for ${shortened.join(', ')}: data older than the new limit is deleted within the hour and cannot be recovered.`"
          confirm-label="Save and delete"
          :action="save"
        >
          <Button type="button" :disabled="anyInvalid">Save</Button>
        </ConfirmDialog>
        <Button v-else type="button" :disabled="anyInvalid" @click="save()">Save</Button>
      </div>
    </form>
    <p v-else class="mt-3 text-sm text-muted-foreground">Loading…</p>
  </section>
</template>
