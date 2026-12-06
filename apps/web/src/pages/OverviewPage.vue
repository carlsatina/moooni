<script setup lang="ts">
import { computed, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Pencil, Plus, RotateCcw } from '@lucide/vue';
import { api, unwrap, type DashboardCard } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import DashboardCardFrame from '@/components/dashboard/DashboardCardFrame.vue';
import AddCardDialog from '@/components/dashboard/AddCardDialog.vue';
import CardSettingsDialog from '@/components/dashboard/CardSettingsDialog.vue';
import { CARDS, newCardId, type CardType } from '@/components/dashboard/catalog';

/** Configurable overview (ADR 0038): the member's cards, edited as a draft and saved in one go. */
const MAX_CARDS = 24;
const auth = useAuth();
const qc = useQueryClient();
const orgId = computed(() => auth.currentOrg!.id);
const layoutKey = computed(() => ['dashboard-layout', orgId.value]);

const layout = useQuery({
  queryKey: layoutKey,
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/dashboard', { params: { path: { orgId: orgId.value } } })),
  staleTime: Infinity,
});
const projects = useQuery({
  queryKey: ['projects', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId: orgId.value } } })),
});

const draft = ref<DashboardCard[] | null>(null);
const editing = computed(() => draft.value !== null);
/** Cards of types this build does not know (from a newer server) are kept but not shown. */
const cards = computed(() => (draft.value ?? layout.data.value?.data.cards ?? []).filter((c) => c.type in CARDS));

const startEditing = () => {
  draft.value = JSON.parse(JSON.stringify(layout.data.value?.data.cards ?? [])) as DashboardCard[];
  save.reset();
};
const cancel = () => (draft.value = null);
function move(id: string, delta: -1 | 1) {
  const list = draft.value!;
  const visible = cards.value;
  const i = visible.findIndex((c) => c.id === id);
  const other = visible[i + delta];
  if (!other) return;
  const a = list.findIndex((c) => c.id === id);
  const b = list.findIndex((c) => c.id === other.id);
  [list[a], list[b]] = [list[b]!, list[a]!];
}
const remove = (id: string) => (draft.value = draft.value!.filter((c) => c.id !== id));
function add(type: CardType) {
  const info = CARDS[type];
  draft.value!.push({ id: newCardId(), type, size: info.defaultSize, ...(info.defaultPeriod ? { period: info.defaultPeriod } : {}) });
}
const configuring = ref<DashboardCard | null>(null);
const settingsOpen = ref(false);
const configure = (c: DashboardCard) => {
  configuring.value = c;
  settingsOpen.value = true;
};
const applySettings = (c: DashboardCard) => (draft.value = draft.value!.map((x) => (x.id === c.id ? c : x)));
const addOpen = ref(false);

const save = useMutation({
  mutationFn: () => unwrap(api.PUT('/api/v1/organizations/{orgId}/dashboard', { params: { path: { orgId: orgId.value } }, body: { cards: draft.value! } })),
  onSuccess: (r) => {
    qc.setQueryData(layoutKey.value, r);
    draft.value = null;
  },
});
const reset = async () => {
  const r = await unwrap(api.DELETE('/api/v1/organizations/{orgId}/dashboard', { params: { path: { orgId: orgId.value } } }));
  qc.setQueryData(layoutKey.value, r);
  draft.value = null;
};
</script>

<template>
  <PageHeader :title="auth.currentOrg?.name ?? 'Overview'" description="What is happening across this organization right now.">
    <template #actions>
      <template v-if="editing">
        <ConfirmDialog
          v-if="layout.data.value?.data.custom"
          title="Reset the overview?"
          description="Your cards are replaced by the default set."
          confirm-label="Reset"
          :action="reset"
        >
          <Button variant="ghost" size="sm"><RotateCcw class="size-4" /> Reset to default</Button>
        </ConfirmDialog>
        <Button variant="outline" size="sm" :disabled="draft!.length >= MAX_CARDS" @click="addOpen = true"><Plus class="size-4" /> Add card</Button>
        <Button variant="outline" size="sm" @click="cancel">Cancel</Button>
        <Button size="sm" :disabled="save.isPending.value" @click="save.mutate()">Save</Button>
      </template>
      <Button v-else variant="outline" size="sm" :disabled="!layout.data.value" @click="startEditing"><Pencil class="size-4" /> Customize</Button>
    </template>
  </PageHeader>

  <ErrorState v-if="layout.error.value" :error="layout.error.value" class="mb-4" />
  <ErrorState v-if="save.error.value" :error="save.error.value" class="mb-4" />
  <p v-if="editing" class="mb-3 text-sm text-muted-foreground">
    Add, remove, move and configure cards, then save. {{ draft!.length }} of {{ MAX_CARDS }} cards.
  </p>

  <div v-if="layout.isPending.value" class="grid gap-4 lg:grid-cols-3">
    <Skeleton class="h-28 lg:col-span-3" />
    <Skeleton class="h-56 lg:col-span-2" />
    <Skeleton class="h-56" />
  </div>
  <div v-else-if="!cards.length" class="rounded-xl border border-dashed p-10 text-center">
    <p class="text-sm text-muted-foreground">No cards on your overview.</p>
    <Button class="mt-3" size="sm" @click="editing ? (addOpen = true) : (startEditing(), (addOpen = true))"><Plus class="size-4" /> Add card</Button>
  </div>
  <div v-else class="grid gap-4 lg:grid-cols-3">
    <DashboardCardFrame
      v-for="(c, i) in cards"
      :key="c.id"
      :card="c"
      :org-id="orgId"
      :projects="projects.data.value?.data"
      :editing="editing"
      :first="i === 0"
      :last="i === cards.length - 1"
      @move="move(c.id, $event)"
      @remove="remove(c.id)"
      @configure="configure(c)"
    />
  </div>

  <AddCardDialog v-model:open="addOpen" @add="add" />
  <CardSettingsDialog v-model:open="settingsOpen" :card="configuring" :projects="projects.data.value?.data" @save="applySettings" />
</template>
