<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Copy, Pencil, Plus, RotateCcw, Trash2, Type } from '@lucide/vue';
import { api, unwrap, type DashboardCard, type DashboardList } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import DashboardCardFrame from '@/components/dashboard/DashboardCardFrame.vue';
import AddCardDialog from '@/components/dashboard/AddCardDialog.vue';
import CardSettingsDialog from '@/components/dashboard/CardSettingsDialog.vue';
import DashboardNameDialog from '@/components/dashboard/DashboardNameDialog.vue';
import { CARDS, newCardId, type CardType } from '@/components/dashboard/catalog';

/**
 * Overview dashboards (ADR 0038, 0039): a "Default" tab (the organization default, editable by administrators) and the
 * member's own named dashboards. Edits happen on a draft and are saved in one go.
 */
const MAX_CARDS = 24;
const MAX_DASHBOARDS = 10;
const DEFAULT = 'default';
const auth = useAuth();
const qc = useQueryClient();
const route = useRoute();
const router = useRouter();
const orgId = computed(() => auth.currentOrg!.id);
const listKey = computed(() => ['dashboards', orgId.value]);

const list = useQuery({
  queryKey: listKey,
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/dashboards', { params: { path: { orgId: orgId.value } } })),
  staleTime: 60_000,
});
const projects = useQuery({
  queryKey: ['projects', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId: orgId.value } } })),
});
const setList = (fn: (l: DashboardList) => DashboardList) => {
  const cur = qc.getQueryData<DashboardList>(listKey.value);
  if (cur) qc.setQueryData(listKey.value, fn(cur));
};

// ---------- selected tab: ?dashboard=, else the last one used in this organization, else Default ----------
const lastKey = computed(() => `moooni.dashboard.${orgId.value}`);
const selected = ref<string>(typeof route.query.dashboard === 'string' ? route.query.dashboard : (localStorage.getItem(lastKey.value) ?? DEFAULT));
const mine = computed(() => list.data.value?.data ?? []);
const current = computed(() => mine.value.find((d) => d.id === selected.value) ?? null);
const isDefault = computed(() => !current.value);
const isActive = (id: string) => (id === DEFAULT ? isDefault.value : current.value?.id === id);
watch(
  () => list.data.value,
  (l) => {
    if (l && selected.value !== DEFAULT && !l.data.some((d) => d.id === selected.value)) selected.value = DEFAULT;
  },
  { immediate: true },
);
watch(selected, (id) => {
  localStorage.setItem(lastKey.value, id);
  router.replace({ query: { ...route.query, dashboard: id === DEFAULT ? undefined : id } });
});

const savedCards = computed(() => current.value?.cards ?? list.data.value?.default.cards ?? []);
const canEditDefault = computed(() => list.data.value?.default.canEdit ?? false);

// ---------- editing ----------
const draft = ref<DashboardCard[] | null>(null);
const editing = computed(() => draft.value !== null);
/** Cards of types this build does not know (from a newer server) are kept but not shown. */
const cards = computed(() => (draft.value ?? savedCards.value).filter((c) => c.type in CARDS));

const select = (id: string) => {
  if (!editing.value) selected.value = id;
};
const startEditing = () => {
  draft.value = JSON.parse(JSON.stringify(savedCards.value)) as DashboardCard[];
  save.reset();
};
const cancel = () => (draft.value = null);
/** Moves card `id` to where card `targetId` is (drag and drop), or one step (buttons). */
function moveTo(id: string, targetId: string) {
  const all = draft.value!;
  const from = all.findIndex((c) => c.id === id);
  const to = all.findIndex((c) => c.id === targetId);
  if (from < 0 || to < 0 || from === to) return;
  const [card] = all.splice(from, 1);
  all.splice(to, 0, card!);
}
function step(id: string, delta: -1 | 1) {
  const i = cards.value.findIndex((c) => c.id === id);
  const other = cards.value[i + delta];
  if (other) moveTo(id, other.id);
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
  mutationFn: async () => {
    const body = { cards: draft.value! };
    if (current.value) {
      const r = await unwrap(api.PATCH('/api/v1/dashboards/{dashboardId}', { params: { path: { dashboardId: current.value.id } }, body }));
      setList((l) => ({ ...l, data: l.data.map((d) => (d.id === r.data.id ? r.data : d)) }));
    } else {
      const r = await unwrap(api.PUT('/api/v1/organizations/{orgId}/default-dashboard', { params: { path: { orgId: orgId.value } }, body }));
      setList((l) => ({ ...l, default: r.data }));
    }
  },
  onSuccess: () => (draft.value = null),
});

// ---------- dashboards: create, save a copy, rename, delete; reset the default ----------
type NameMode = 'create' | 'copy' | 'rename';
const nameOpen = ref(false);
const nameMode = ref<NameMode>('create');
const openName = (mode: NameMode) => {
  nameMode.value = mode;
  nameOpen.value = true;
};
const NAME_TEXT: Record<NameMode, { title: string; description?: string; confirm: string }> = {
  create: { title: 'New dashboard', description: 'It starts as a copy of the Default tab; customize it afterwards.', confirm: 'Create' },
  copy: { title: 'Save as my dashboard', description: 'Your changes are saved as a dashboard of your own. The default stays as it is.', confirm: 'Save' },
  rename: { title: 'Rename dashboard', confirm: 'Rename' },
};
async function submitName(name: string) {
  if (nameMode.value === 'rename') {
    const r = await unwrap(api.PATCH('/api/v1/dashboards/{dashboardId}', { params: { path: { dashboardId: current.value!.id } }, body: { name } }));
    setList((l) => ({ ...l, data: l.data.map((d) => (d.id === r.data.id ? r.data : d)) }));
    return;
  }
  const mode = nameMode.value;
  const body = mode === 'copy' ? { name, cards: draft.value! } : { name };
  const r = await unwrap(api.POST('/api/v1/organizations/{orgId}/dashboards', { params: { path: { orgId: orgId.value } }, body }));
  setList((l) => ({ ...l, data: [...l.data, r.data] }));
  draft.value = null;
  selected.value = r.data.id;
  if (mode === 'create') startEditing();
}
async function deleteCurrent() {
  const id = current.value!.id;
  await unwrap(api.DELETE('/api/v1/dashboards/{dashboardId}', { params: { path: { dashboardId: id } } }));
  setList((l) => ({ ...l, data: l.data.filter((d) => d.id !== id) }));
  draft.value = null;
  selected.value = DEFAULT;
}
async function resetDefault() {
  const r = await unwrap(api.DELETE('/api/v1/organizations/{orgId}/default-dashboard', { params: { path: { orgId: orgId.value } } }));
  setList((l) => ({ ...l, default: r.data }));
  draft.value = null;
}
</script>

<template>
  <PageHeader :title="auth.currentOrg?.name ?? 'Overview'" description="What is happening across this organization right now.">
    <template #actions>
      <template v-if="editing">
        <ConfirmDialog
          v-if="isDefault && canEditDefault && list.data.value?.default.source === 'organization'"
          title="Reset the default dashboard?"
          description="Everyone's Default tab goes back to the built-in cards."
          confirm-label="Reset"
          :action="resetDefault"
        >
          <Button variant="ghost" size="sm"><RotateCcw class="size-4" /> Reset to built-in</Button>
        </ConfirmDialog>
        <Button variant="outline" size="sm" :disabled="draft!.length >= MAX_CARDS" @click="addOpen = true"><Plus class="size-4" /> Add card</Button>
        <Button variant="outline" size="sm" @click="cancel">Cancel</Button>
        <Button v-if="isDefault && !canEditDefault" size="sm" :disabled="mine.length >= MAX_DASHBOARDS" @click="openName('copy')">
          <Copy class="size-4" /> Save as my dashboard
        </Button>
        <Button v-else size="sm" :disabled="save.isPending.value" @click="save.mutate()">Save</Button>
      </template>
      <template v-else-if="current">
        <Button variant="ghost" size="sm" @click="openName('rename')"><Type class="size-4" /> Rename</Button>
        <ConfirmDialog :title="`Delete “${current.name}”?`" description="This dashboard is removed. Your other dashboards and the default stay." confirm-label="Delete" :action="deleteCurrent">
          <Button variant="ghost" size="sm"><Trash2 class="size-4" /> Delete</Button>
        </ConfirmDialog>
        <Button variant="outline" size="sm" @click="startEditing"><Pencil class="size-4" /> Customize</Button>
      </template>
      <Button v-else variant="outline" size="sm" :disabled="!list.data.value" @click="startEditing"><Pencil class="size-4" /> Customize</Button>
    </template>
  </PageHeader>

  <div class="mb-4 flex flex-wrap items-center gap-1 border-b" role="tablist" aria-label="Dashboards">
    <button
      v-for="t in [{ id: DEFAULT, name: 'Default' }, ...mine]"
      :key="t.id"
      type="button"
      role="tab"
      :aria-selected="isActive(t.id)"
      :disabled="editing && !isActive(t.id)"
      class="-mb-px max-w-48 truncate border-b-2 px-3 py-2 text-sm transition-colors disabled:opacity-50"
      :class="isActive(t.id) ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'"
      @click="select(t.id)"
    >
      {{ t.name }}
    </button>
    <Button v-if="!editing" variant="ghost" size="sm" class="ml-1" :disabled="!list.data.value || mine.length >= MAX_DASHBOARDS" @click="openName('create')">
      <Plus class="size-4" /> New dashboard
    </Button>
  </div>

  <ErrorState v-if="list.error.value" :error="list.error.value" class="mb-4" />
  <ErrorState v-if="save.error.value" :error="save.error.value" class="mb-4" />
  <p v-if="editing" class="mb-3 text-sm text-muted-foreground">
    <template v-if="isDefault && canEditDefault">You are editing the organization's default dashboard: everyone sees it on their Default tab. </template>
    <template v-else-if="isDefault">The default is chosen by your administrators; your changes are saved as a dashboard of your own. </template>
    Drag cards or use the arrows to reorder. {{ draft!.length }} of {{ MAX_CARDS }} cards.
  </p>

  <div v-if="list.isPending.value" class="grid gap-4 lg:grid-cols-3">
    <Skeleton class="h-28 lg:col-span-3" />
    <Skeleton class="h-56 lg:col-span-2" />
    <Skeleton class="h-56" />
  </div>
  <div v-else-if="!cards.length" class="rounded-xl border border-dashed p-10 text-center">
    <p class="text-sm text-muted-foreground">No cards on this dashboard.</p>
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
      @move="step(c.id, $event)"
      @drop-card="moveTo($event, c.id)"
      @remove="remove(c.id)"
      @configure="configure(c)"
    />
  </div>

  <AddCardDialog v-model:open="addOpen" @add="add" />
  <CardSettingsDialog v-model:open="settingsOpen" :card="configuring" :projects="projects.data.value?.data" @save="applySettings" />
  <DashboardNameDialog
    v-model:open="nameOpen"
    :title="NAME_TEXT[nameMode].title"
    :description="NAME_TEXT[nameMode].description"
    :confirm-label="NAME_TEXT[nameMode].confirm"
    :initial="nameMode === 'rename' ? current?.name : ''"
    :action="submitName"
  />
</template>
