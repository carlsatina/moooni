<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Trash2, UserPlus } from '@lucide/vue';
import { api, unwrap, type OrgRole } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { timeAgo } from '@/lib/format';
import PageHeader from '@/components/app/PageHeader.vue';
import ErrorState from '@/components/app/ErrorState.vue';
import ConfirmDialog from '@/components/app/ConfirmDialog.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

const ROLES: OrgRole[] = ['ORGANIZATION_OWNER', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER'];
const label = (r: string) => r.replace('ORGANIZATION_', '').toLowerCase();
const auth = useAuth();
const qc = useQueryClient();
const orgId = auth.currentOrg!.id;
const members = useQuery({
  queryKey: ['members', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/members', { params: { path: { orgId } } })),
});
const canManage = computed(() => auth.can('member:manage'));
const error = ref<unknown>(null);

const open = ref(false);
const form = reactive({ email: '', name: '', password: '', role: 'DEVELOPER' as OrgRole });
const add = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/organizations/{orgId}/members', {
        params: { path: { orgId } },
        body: { email: form.email, role: form.role, ...(form.name ? { name: form.name } : {}), ...(form.password ? { password: form.password } : {}) },
      }),
    ),
  onSuccess: () => {
    open.value = false;
    Object.assign(form, { email: '', name: '', password: '', role: 'DEVELOPER' });
    qc.invalidateQueries({ queryKey: ['members'] });
  },
});

async function changeRole(userId: string, role: OrgRole) {
  error.value = null;
  try {
    await unwrap(api.PATCH('/api/v1/organizations/{orgId}/members/{userId}', { params: { path: { orgId, userId } }, body: { role } }));
    qc.invalidateQueries({ queryKey: ['members'] });
  } catch (e) {
    error.value = e;
    qc.invalidateQueries({ queryKey: ['members'] });
  }
}
// ---- project access (ADR 0030) ----
const projects = useQuery({
  queryKey: ['projects', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/projects', { params: { path: { orgId } } })),
});
const projectName = (id: string) => projects.data.value?.data.find((p) => p.id === id)?.name ?? 'deleted project';
const unrestrictedRole = (r: string) => r === 'ORGANIZATION_OWNER' || r === 'ADMIN';
type MemberRow = NonNullable<typeof members.data.value>['data'][number];
const access = ref<MemberRow | null>(null);
const accessForm = reactive({ all: true, ids: [] as string[] });
function editAccess(m: MemberRow) {
  access.value = m;
  Object.assign(accessForm, { all: m.projectIds === null, ids: [...(m.projectIds ?? [])] });
}
const toggle = (id: string, on: boolean) => {
  accessForm.ids = on ? [...new Set([...accessForm.ids, id])] : accessForm.ids.filter((x) => x !== id);
};
const saveAccess = useMutation({
  mutationFn: () =>
    unwrap(
      api.PATCH('/api/v1/organizations/{orgId}/members/{userId}', {
        params: { path: { orgId, userId: access.value!.userId } },
        body: { projectIds: accessForm.all ? null : accessForm.ids },
      }),
    ),
  onSuccess: () => {
    access.value = null;
    qc.invalidateQueries({ queryKey: ['members'] });
  },
});

const remove = (userId: string) =>
  unwrap(api.DELETE('/api/v1/organizations/{orgId}/members/{userId}', { params: { path: { orgId, userId } } })).then(() =>
    qc.invalidateQueries({ queryKey: ['members'] }),
  );
</script>

<template>
  <PageHeader title="Members" description="People with access to this organization and their roles.">
    <template #actions>
      <Dialog v-if="canManage" v-model:open="open">
        <DialogTrigger as-child><Button><UserPlus class="size-4" /> Add member</Button></DialogTrigger>
        <DialogContent class="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Add member</DialogTitle>
            <DialogDescription>Existing users are added by email. For new users, also set a name and an initial password to share with them; with single sign-on, leave the password empty and they sign in through your identity provider.</DialogDescription>
          </DialogHeader>
          <form class="space-y-4" @submit.prevent="add.mutate()">
            <div class="space-y-1.5"><Label for="memail">Email</Label><Input id="memail" v-model="form.email" type="email" required /></div>
            <div class="space-y-1.5">
              <Label>Role</Label>
              <Select v-model="form.role">
                <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem v-for="r in ROLES" :key="r" :value="r">{{ label(r) }}</SelectItem></SelectContent>
              </Select>
            </div>
            <div class="space-y-1.5"><Label for="mname">Name (new users)</Label><Input id="mname" v-model="form.name" maxlength="100" /></div>
            <div class="space-y-1.5"><Label for="mpw">Initial password (new users)</Label><Input id="mpw" v-model="form.password" type="password" autocomplete="new-password" /></div>
            <ErrorState v-if="add.error.value" :error="add.error.value" />
            <DialogFooter><Button type="submit" :disabled="add.isPending.value">Add</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </template>
  </PageHeader>

  <ErrorState v-if="members.error.value || error" :error="members.error.value || error" class="mb-3" />
  <div class="overflow-x-auto rounded-xl border bg-card">
    <Table>
      <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Email</TableHead><TableHead>Role</TableHead><TableHead>Projects</TableHead><TableHead>Joined</TableHead><TableHead class="w-10" /></TableRow></TableHeader>
      <TableBody>
        <TableRow v-for="m in members.data.value?.data ?? []" :key="m.userId">
          <TableCell class="font-medium">{{ m.name }} <Badge v-if="m.userId === auth.me?.user.id" variant="outline" class="ml-1">you</Badge></TableCell>
          <TableCell class="text-muted-foreground">{{ m.email }}</TableCell>
          <TableCell>
            <Select v-if="canManage" :model-value="m.role" @update:model-value="(r) => changeRole(m.userId, r as OrgRole)">
              <SelectTrigger class="h-8 w-36" :aria-label="`Role of ${m.name}`"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem v-for="r in ROLES" :key="r" :value="r">{{ label(r) }}</SelectItem></SelectContent>
            </Select>
            <Badge v-else variant="secondary">{{ label(m.role) }}</Badge>
          </TableCell>
          <TableCell class="text-sm">
            <span v-if="m.projectIds === null" class="text-muted-foreground">All projects</span>
            <span v-else-if="!m.projectIds.length" class="text-destructive">None</span>
            <span v-else :title="m.projectIds.map(projectName).join(', ')">{{ m.projectIds.length === 1 ? projectName(m.projectIds[0]!) : `${m.projectIds.length} projects` }}</span>
            <Button v-if="canManage && !unrestrictedRole(m.role)" variant="link" size="sm" class="h-auto px-1" @click="editAccess(m)">Change</Button>
          </TableCell>
          <TableCell class="text-sm text-muted-foreground">{{ timeAgo(m.createdAt) }}</TableCell>
          <TableCell>
            <ConfirmDialog v-if="canManage" :title="`Remove ${m.name}?`" description="They lose access to this organization immediately." confirm-label="Remove" :action="() => remove(m.userId)">
              <Button variant="ghost" size="icon" :aria-label="`Remove ${m.name}`"><Trash2 class="size-4" /></Button>
            </ConfirmDialog>
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
  </div>

  <Dialog :open="!!access" @update:open="(v) => !v && (access = null)">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Project access for {{ access?.name }}</DialogTitle>
        <DialogDescription>Their role ({{ access ? label(access.role) : '' }}) applies in the projects they can see. Other projects are hidden from them entirely.</DialogDescription>
      </DialogHeader>
      <form class="space-y-4" @submit.prevent="saveAccess.mutate()">
        <div class="flex items-center gap-2">
          <Checkbox id="all-projects" v-model="accessForm.all" />
          <Label for="all-projects">All projects, including future ones</Label>
        </div>
        <fieldset v-if="!accessForm.all" class="max-h-64 space-y-2 overflow-y-auto rounded-md border p-3">
          <legend class="px-1 text-xs text-muted-foreground">Only these projects</legend>
          <div v-for="p in projects.data.value?.data ?? []" :key="p.id" class="flex items-center gap-2">
            <Checkbox :id="`p-${p.id}`" :model-value="accessForm.ids.includes(p.id)" @update:model-value="(v) => toggle(p.id, v === true)" />
            <Label :for="`p-${p.id}`" class="font-normal">{{ p.name }}</Label>
          </div>
        </fieldset>
        <ErrorState v-if="saveAccess.error.value" :error="saveAccess.error.value" />
        <DialogFooter>
          <Button type="button" variant="outline" @click="access = null">Cancel</Button>
          <Button type="submit" :disabled="saveAccess.isPending.value">Save</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
