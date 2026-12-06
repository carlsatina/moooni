<script setup lang="ts">
/** Public status page of a project (ADR 0045): settings, the checks it shows, and notices. */
import { computed, ref, watch } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowDown, ArrowUp, ExternalLink, Megaphone, Plus } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime } from '@/lib/format';
import ErrorState from '@/components/app/ErrorState.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import EmptyState from '@/components/app/EmptyState.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

type Impact = 'none' | 'minor' | 'major' | 'critical';
type NoticeStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';

const props = defineProps<{ projectId: string; projectSlug: string; monitors: { id: string; name: string }[] }>();
const auth = useAuth();
const qc = useQueryClient();
const canConfigure = computed(() => auth.can('project:manage'));
const canPost = computed(() => auth.can('alert:manage'));

const IMPACTS: { value: Impact; label: string }[] = [
  { value: 'none', label: 'Announcement (no impact)' },
  { value: 'minor', label: 'Minor: degraded performance' },
  { value: 'major', label: 'Major: partial outage' },
  { value: 'critical', label: 'Critical: full outage' },
];
const STATUSES: { value: NoticeStatus; label: string }[] = [
  { value: 'investigating', label: 'Investigating' },
  { value: 'identified', label: 'Identified' },
  { value: 'monitoring', label: 'Monitoring' },
  { value: 'resolved', label: 'Resolved' },
];
const label = (list: { value: string; label: string }[], v: string) => list.find((x) => x.value === v)?.label ?? v;

const page = useQuery({
  queryKey: ['status-page', () => props.projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/status-page', { params: { path: { projectId: props.projectId } } })),
});
const exists = computed(() => !!page.data.value?.data);

// Settings form
const form = ref({ slug: '', title: '', description: '', published: false });
/** Every check of the project, with whether it is shown and its public name; shown ones first, in page order. */
const rows = ref<{ monitorId: string; internal: string; shown: boolean; name: string }[]>([]);
const saved = ref(false);
function load() {
  const p = page.data.value?.data;
  form.value = p
    ? { slug: p.slug, title: p.title, description: p.description ?? '', published: p.published }
    : { slug: props.projectSlug.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60), title: 'Service status', description: '', published: false };
  const shown = p?.components ?? [];
  const internal = new Map(props.monitors.map((m) => [m.id, m.name]));
  rows.value = [
    ...shown.filter((c) => internal.has(c.monitorId)).map((c) => ({ monitorId: c.monitorId, internal: internal.get(c.monitorId)!, shown: true, name: c.name === internal.get(c.monitorId) ? '' : c.name })),
    ...props.monitors.filter((m) => !shown.some((c) => c.monitorId === m.id)).map((m) => ({ monitorId: m.id, internal: m.name, shown: false, name: '' })),
  ];
}
watch([() => page.data.value, () => props.monitors.map((m) => m.id).join()], load, { immediate: true });
const dirty = () => (saved.value = false);
function move(i: number, d: -1 | 1) {
  const r = rows.value;
  [r[i], r[i + d]] = [r[i + d]!, r[i]!];
  dirty();
}
const origin = window.location.origin;
const publicUrl = computed(() => `${origin}/status/${page.data.value?.data?.slug ?? form.value.slug}`);

const save = useMutation({
  mutationFn: () =>
    unwrap(
      api.PUT('/api/v1/projects/{projectId}/status-page', {
        params: { path: { projectId: props.projectId } },
        body: {
          slug: form.value.slug.trim().toLowerCase(),
          title: form.value.title,
          description: form.value.description.trim() || null,
          published: form.value.published,
          components: rows.value.filter((r) => r.shown).map((r) => ({ monitorId: r.monitorId, ...(r.name.trim() ? { name: r.name.trim() } : {}) })),
        },
      }),
    ),
  onSuccess: (d) => {
    qc.setQueryData(['status-page', props.projectId], d);
    saved.value = true;
  },
});
const remove = () =>
  unwrap(api.DELETE('/api/v1/projects/{projectId}/status-page', { params: { path: { projectId: props.projectId } } })).then(() => {
    qc.invalidateQueries({ queryKey: ['status-page'] });
    qc.removeQueries({ queryKey: ['status-notices'] });
  });

// Notices
const notices = useQuery({
  queryKey: ['status-notices', () => props.projectId],
  queryFn: () => unwrap(api.GET('/api/v1/projects/{projectId}/status-page/notices', { params: { path: { projectId: props.projectId } } })),
  enabled: exists,
});
const shownChecks = computed(() => page.data.value?.data?.components ?? []);
const checkName = (id: string) => shownChecks.value.find((c) => c.monitorId === id)?.name ?? 'removed check';

const noticeOpen = ref(false);
const draft = ref({ title: '', impact: 'minor' as Impact, status: 'investigating' as NoticeStatus, message: '', monitorIds: [] as string[] });
function openNotice() {
  draft.value = { title: '', impact: 'minor', status: 'investigating', message: '', monitorIds: [] };
  postNotice.reset();
  noticeOpen.value = true;
}
const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id));
const postNotice = useMutation({
  mutationFn: () => unwrap(api.POST('/api/v1/projects/{projectId}/status-page/notices', { params: { path: { projectId: props.projectId } }, body: draft.value })),
  onSuccess: () => {
    qc.invalidateQueries({ queryKey: ['status-notices'] });
    noticeOpen.value = false;
  },
});

const updating = ref<string | null>(null);
const upd = ref({ status: 'identified' as NoticeStatus, message: '', impact: 'minor' as Impact });
function openUpdate(n: { id: string; status: string; impact: string }) {
  upd.value = { status: n.status === 'resolved' ? 'resolved' : (n.status as NoticeStatus), message: '', impact: n.impact as Impact };
  postUpdate.reset();
  updating.value = n.id;
}
const postUpdate = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/projects/{projectId}/status-page/notices/{noticeId}/updates', {
        params: { path: { projectId: props.projectId, noticeId: updating.value! } },
        body: upd.value,
      }),
    ),
  onSuccess: () => {
    qc.invalidateQueries({ queryKey: ['status-notices'] });
    updating.value = null;
  },
});
const deleteNotice = (id: string) => () =>
  unwrap(api.DELETE('/api/v1/projects/{projectId}/status-page/notices/{noticeId}', { params: { path: { projectId: props.projectId, noticeId: id } } })).then(() =>
    qc.invalidateQueries({ queryKey: ['status-notices'] }),
  );
const impactClass = (i: string) =>
  i === 'critical' ? 'bg-red-500/15 text-red-700 dark:text-red-300' : i === 'major' ? 'bg-orange-500/15 text-orange-700 dark:text-orange-300' : i === 'minor' ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300' : 'bg-muted';
</script>

<template>
  <ErrorState v-if="page.error.value" :error="page.error.value" />
  <div v-else-if="page.isPending.value" class="rounded-xl border bg-card p-8 text-center text-sm text-muted-foreground">Loading…</div>
  <div v-else class="grid gap-4 xl:grid-cols-2">
    <section class="rounded-xl border bg-card p-4" aria-labelledby="sp-settings">
      <div class="flex items-start justify-between gap-2">
        <div>
          <h2 id="sp-settings" class="font-medium">Public status page</h2>
          <p class="mt-1 text-sm text-muted-foreground">
            Anyone with the address can see it, without signing in. It shows only the checks you tick, under the names you give them: never their addresses, errors or response times.
          </p>
        </div>
        <a v-if="page.data.value?.data?.published" :href="publicUrl" target="_blank" rel="noopener" class="inline-flex shrink-0 items-center gap-1 text-sm text-primary hover:underline">
          Open <ExternalLink class="size-3.5" />
        </a>
      </div>
      <form class="mt-4 grid gap-3" @submit.prevent="save.mutate()">
        <fieldset :disabled="!canConfigure" class="grid gap-3">
          <div class="grid gap-1.5">
            <Label for="sp-slug">Address</Label>
            <div class="flex items-center gap-1 text-sm">
              <span class="text-muted-foreground">{{ origin }}/status/</span>
              <Input id="sp-slug" v-model="form.slug" class="flex-1 font-mono" required minlength="3" maxlength="60" pattern="[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,59}" title="3–60 lower-case letters, digits and hyphens" @input="dirty" />
            </div>
          </div>
          <div class="grid gap-1.5"><Label for="sp-title">Title</Label><Input id="sp-title" v-model="form.title" required maxlength="120" @input="dirty" /></div>
          <div class="grid gap-1.5"><Label for="sp-desc">Description (optional)</Label><Textarea id="sp-desc" v-model="form.description" maxlength="1000" rows="2" @input="dirty" /></div>

          <div>
            <div class="mb-1.5 text-sm font-medium">Checks shown</div>
            <p v-if="!rows.length" class="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">This project has no uptime checks yet.</p>
            <div v-for="(r, i) in rows" :key="r.monitorId" class="flex items-center gap-2 border-b py-1.5 last:border-b-0" data-testid="status-component">
              <Checkbox :id="`sp-c-${r.monitorId}`" v-model="r.shown" :aria-label="`Show ${r.internal}`" @update:model-value="dirty" />
              <label :for="`sp-c-${r.monitorId}`" class="w-40 truncate text-sm" :title="r.internal">{{ r.internal }}</label>
              <Input v-model="r.name" :disabled="!r.shown" class="h-8 flex-1" maxlength="120" :placeholder="`Public name (default: ${r.internal})`" :aria-label="`Public name for ${r.internal}`" @input="dirty" />
              <Button type="button" variant="ghost" size="icon" :disabled="i === 0" :aria-label="`Move ${r.internal} up`" @click="move(i, -1)"><ArrowUp class="size-4" /></Button>
              <Button type="button" variant="ghost" size="icon" :disabled="i === rows.length - 1" :aria-label="`Move ${r.internal} down`" @click="move(i, 1)"><ArrowDown class="size-4" /></Button>
            </div>
          </div>

          <label class="flex items-center gap-2 text-sm">
            <Checkbox v-model="form.published" aria-label="Published" @update:model-value="dirty" />
            Published: the page is public at the address above
          </label>
        </fieldset>
        <ErrorState v-if="save.error.value" :error="save.error.value" />
        <div v-if="canConfigure" class="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" :disabled="save.isPending.value">{{ exists ? 'Save status page' : 'Create status page' }}</Button>
          <span v-if="saved" class="text-sm text-success" role="status">Saved{{ form.published ? '. Changes show within 30 seconds.' : '.' }}</span>
          <ConfirmDialog v-if="exists" title="Delete status page?" description="The page and all its notices are deleted and the address stops working." confirm-label="Delete" :action="remove">
            <Button type="button" variant="ghost" size="sm" class="ml-auto text-destructive">Delete page</Button>
          </ConfirmDialog>
        </div>
        <p v-else class="text-sm text-muted-foreground">Only administrators of the project can change these settings.</p>
      </form>
    </section>

    <section class="rounded-xl border bg-card p-4" aria-labelledby="sp-notices">
      <div class="flex items-center justify-between gap-2">
        <h2 id="sp-notices" class="font-medium">Notices</h2>
        <Button v-if="canPost && exists" size="sm" variant="outline" @click="openNotice"><Plus class="size-4" /> Post notice</Button>
      </div>
      <p class="mt-1 text-sm text-muted-foreground">Incidents and announcements for your users. Internal incidents are never shown on the page; post a notice to tell visitors what is going on.</p>
      <p v-if="!exists" class="mt-4 rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">Create the status page first.</p>
      <template v-else>
        <ErrorState v-if="notices.error.value" :error="notices.error.value" class="mt-3" />
        <EmptyState v-else-if="notices.data.value && !notices.data.value.data.length" :icon="Megaphone" title="No notices" class="mt-4" />
        <ul v-else class="mt-3 divide-y">
          <li v-for="n in notices.data.value?.data ?? []" :key="n.id" class="py-3" data-testid="status-notice">
            <div class="flex items-start gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium">{{ n.title }}</span>
                  <span class="rounded px-1.5 text-xs" :class="impactClass(n.impact)">{{ n.impact === 'none' ? 'announcement' : n.impact }}</span>
                  <span class="rounded px-1.5 text-xs" :class="n.resolvedAt ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'">{{ label(STATUSES, n.status) }}</span>
                </div>
                <div class="text-xs text-muted-foreground">
                  {{ formatDateTime(n.createdAt) }} · {{ n.monitorIds.length ? n.monitorIds.map(checkName).join(', ') : 'whole service' }}
                </div>
                <ol class="mt-2 space-y-1.5 border-l pl-3">
                  <li v-for="(u, i) in n.updates" :key="i" class="text-sm">
                    <span class="font-medium">{{ label(STATUSES, u.status) }}</span>
                    <span class="text-xs text-muted-foreground"> · {{ formatDateTime(u.createdAt) }}</span>
                    <p class="whitespace-pre-line text-muted-foreground">{{ u.message }}</p>
                  </li>
                </ol>
              </div>
              <div v-if="canPost" class="flex shrink-0 gap-1">
                <Button size="sm" variant="outline" @click="openUpdate(n)">Update</Button>
                <ConfirmDialog title="Delete notice?" :description="`“${n.title}” and its updates disappear from the page. To close a real incident, post a Resolved update instead.`" confirm-label="Delete" :action="deleteNotice(n.id)">
                  <Button size="sm" variant="ghost" class="text-destructive">Delete</Button>
                </ConfirmDialog>
              </div>
            </div>
          </li>
        </ul>
      </template>
    </section>
  </div>

  <Dialog v-model:open="noticeOpen">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Post notice</DialogTitle>
        <DialogDescription>Shown on the public status page at once.</DialogDescription>
      </DialogHeader>
      <form id="notice-form" class="grid gap-3" @submit.prevent="postNotice.mutate()">
        <div class="grid gap-1.5"><Label for="n-title">Title</Label><Input id="n-title" v-model="draft.title" required maxlength="200" placeholder="Checkout is slow" /></div>
        <div class="grid grid-cols-2 gap-3">
          <div class="grid gap-1.5">
            <Label>Impact</Label>
            <Select v-model="draft.impact"><SelectTrigger aria-label="Impact"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="i in IMPACTS" :key="i.value" :value="i.value">{{ i.label }}</SelectItem></SelectContent></Select>
          </div>
          <div class="grid gap-1.5">
            <Label>Status</Label>
            <Select v-model="draft.status"><SelectTrigger aria-label="Status"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="st in STATUSES" :key="st.value" :value="st.value">{{ st.label }}</SelectItem></SelectContent></Select>
          </div>
        </div>
        <div class="grid gap-1.5"><Label for="n-msg">Message</Label><Textarea id="n-msg" v-model="draft.message" required maxlength="5000" rows="4" placeholder="We are looking into slow payments." /></div>
        <fieldset v-if="shownChecks.length" class="grid gap-1">
          <legend class="mb-1 text-sm font-medium">Affected checks (none ticked: the whole service)</legend>
          <label v-for="c in shownChecks" :key="c.monitorId" class="flex items-center gap-2 text-sm">
            <Checkbox :model-value="draft.monitorIds.includes(c.monitorId)" :aria-label="`Affects ${c.name}`" @update:model-value="(v) => (draft.monitorIds = toggle(draft.monitorIds, c.monitorId, v === true))" />
            {{ c.name }}
          </label>
        </fieldset>
        <ErrorState v-if="postNotice.error.value" :error="postNotice.error.value" />
      </form>
      <DialogFooter><Button type="submit" form="notice-form" :disabled="postNotice.isPending.value">Post</Button></DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog :open="updating !== null" @update:open="(v) => !v && (updating = null)">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader><DialogTitle>Update notice</DialogTitle></DialogHeader>
      <form id="update-form" class="grid gap-3" @submit.prevent="postUpdate.mutate()">
        <div class="grid grid-cols-2 gap-3">
          <div class="grid gap-1.5">
            <Label>Status</Label>
            <Select v-model="upd.status"><SelectTrigger aria-label="New status"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="st in STATUSES" :key="st.value" :value="st.value">{{ st.label }}</SelectItem></SelectContent></Select>
          </div>
          <div class="grid gap-1.5">
            <Label>Impact</Label>
            <Select v-model="upd.impact"><SelectTrigger aria-label="New impact"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="i in IMPACTS" :key="i.value" :value="i.value">{{ i.label }}</SelectItem></SelectContent></Select>
          </div>
        </div>
        <div class="grid gap-1.5"><Label for="u-msg">Message</Label><Textarea id="u-msg" v-model="upd.message" required maxlength="5000" rows="4" /></div>
        <ErrorState v-if="postUpdate.error.value" :error="postUpdate.error.value" />
      </form>
      <DialogFooter><Button type="submit" form="update-form" :disabled="postUpdate.isPending.value">Post update</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
