<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { Mail, Trash2, UserPlus } from '@lucide/vue';
import { api, unwrap, type OrgRole } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { formatDateTime, timeAgo } from '@/lib/format';
import CopyButton from '@/components/app/CopyButton.vue';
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

// ---- invitations (ADR 0037) ----
const invitations = useQuery({
  queryKey: ['invitations', orgId],
  queryFn: () => unwrap(api.GET('/api/v1/organizations/{orgId}/invitations', { params: { path: { orgId } } })),
  enabled: canManage,
});
const inviteOpen = ref(false);
const inviteForm = reactive({ email: '', role: 'DEVELOPER' as OrgRole, all: true, ids: [] as string[] });
/** What happened to the last invitation sent or resent: e-mailed, or a link to pass on. */
const outcome = ref<{ email: string; emailSent: boolean; emailError?: string; inviteUrl?: string } | null>(null);
const toggleInvite = (id: string, on: boolean) => {
  inviteForm.ids = on ? [...new Set([...inviteForm.ids, id])] : inviteForm.ids.filter((x) => x !== id);
};
function openInvite() {
  Object.assign(inviteForm, { email: '', role: 'DEVELOPER', all: true, ids: [] });
  outcome.value = null;
  sendInvite.reset();
  inviteOpen.value = true;
}
const sendInvite = useMutation({
  mutationFn: () =>
    unwrap(
      api.POST('/api/v1/organizations/{orgId}/invitations', {
        params: { path: { orgId } },
        body: { email: inviteForm.email, role: inviteForm.role, projectIds: inviteForm.all || unrestrictedRole(inviteForm.role) ? null : inviteForm.ids },
      }),
    ),
  onSuccess: (r) => {
    outcome.value = { email: r.data.email, emailSent: r.emailSent, emailError: r.emailError, inviteUrl: r.inviteUrl };
    qc.invalidateQueries({ queryKey: ['invitations'] });
  },
});
async function resend(id: string, email: string) {
  error.value = null;
  try {
    const r = await unwrap(api.POST('/api/v1/organizations/{orgId}/invitations/{invitationId}/resend', { params: { path: { orgId, invitationId: id } } }));
    outcome.value = { email, emailSent: r.emailSent, emailError: r.emailError, inviteUrl: r.inviteUrl };
    inviteOpen.value = true;
    qc.invalidateQueries({ queryKey: ['invitations'] });
  } catch (e) {
    error.value = e;
  }
}
const revoke = (id: string) =>
  unwrap(api.DELETE('/api/v1/organizations/{orgId}/invitations/{invitationId}', { params: { path: { orgId, invitationId: id } } })).then(() =>
    qc.invalidateQueries({ queryKey: ['invitations'] }),
  );

const remove = (userId: string) =>
  unwrap(api.DELETE('/api/v1/organizations/{orgId}/members/{userId}', { params: { path: { orgId, userId } } })).then(() =>
    qc.invalidateQueries({ queryKey: ['members'] }),
  );
</script>

<template>
  <PageHeader title="Members" description="People with access to this organization and their roles.">
    <template #actions>
      <Button v-if="canManage" @click="openInvite"><Mail class="size-4" /> Invite</Button>
      <Dialog v-if="canManage" v-model:open="open">
        <DialogTrigger as-child><Button variant="outline"><UserPlus class="size-4" /> Add with password</Button></DialogTrigger>
        <DialogContent class="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Add with password</DialogTitle>
            <DialogDescription>Adds someone right away, without an e-mail. Existing users are added by email. For new users, also set a name and an initial password to share with them; with single sign-on, leave the password empty and they sign in through your identity provider. To let people choose their own password, use Invite instead.</DialogDescription>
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

  <template v-if="canManage && invitations.data.value?.data.length">
    <h2 class="mb-2 mt-8 text-sm font-semibold">Pending invitations</h2>
    <div class="overflow-x-auto rounded-xl border bg-card">
      <Table>
        <TableHeader><TableRow><TableHead>Email</TableHead><TableHead>Role</TableHead><TableHead>Invited by</TableHead><TableHead>Link expires</TableHead><TableHead class="w-44" /></TableRow></TableHeader>
        <TableBody>
          <TableRow v-for="i in invitations.data.value.data" :key="i.id">
            <TableCell class="font-medium">{{ i.email }}</TableCell>
            <TableCell><Badge variant="secondary">{{ label(i.role) }}</Badge></TableCell>
            <TableCell class="text-sm text-muted-foreground">{{ i.invitedBy ?? '–' }}</TableCell>
            <TableCell class="text-sm">
              <span v-if="i.expired" class="text-destructive">Expired</span>
              <span v-else class="text-muted-foreground">{{ formatDateTime(i.expiresAt) }}</span>
            </TableCell>
            <TableCell class="text-right">
              <Button variant="ghost" size="sm" @click="resend(i.id, i.email)">Resend</Button>
              <ConfirmDialog :title="`Revoke the invitation for ${i.email}?`" description="The link stops working. You can invite them again later." confirm-label="Revoke" :action="() => revoke(i.id)">
                <Button variant="ghost" size="sm">Revoke</Button>
              </ConfirmDialog>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  </template>

  <Dialog v-model:open="inviteOpen">
    <DialogContent class="sm:max-w-md">
      <template v-if="outcome">
        <DialogHeader>
          <DialogTitle>{{ outcome.emailSent ? 'Invitation sent' : 'Share this link' }}</DialogTitle>
          <DialogDescription v-if="outcome.emailSent">{{ outcome.email }} gets an e-mail with a link to join. It works for 7 days.</DialogDescription>
          <DialogDescription v-else>
            {{ outcome.emailError ?? 'This server does not send e-mail (SMTP is not set up).' }} Send this link to {{ outcome.email }} yourself; it works for 7 days and only once. Treat it like a password.
          </DialogDescription>
        </DialogHeader>
        <div v-if="outcome.inviteUrl" class="flex items-center gap-2">
          <Input :model-value="outcome.inviteUrl" readonly aria-label="Invitation link" class="font-mono text-xs" />
          <CopyButton :text="outcome.inviteUrl" label="Copy link" />
        </div>
        <DialogFooter><Button @click="inviteOpen = false">Done</Button></DialogFooter>
      </template>
      <template v-else>
        <DialogHeader>
          <DialogTitle>Invite someone</DialogTitle>
          <DialogDescription>They get an e-mail with a link to join this organization, choosing their own password. Someone who already has an account joins with it.</DialogDescription>
        </DialogHeader>
        <form class="space-y-4" @submit.prevent="sendInvite.mutate()">
          <div class="space-y-1.5"><Label for="iemail">Email</Label><Input id="iemail" v-model="inviteForm.email" type="email" required autofocus /></div>
          <div class="space-y-1.5">
            <Label>Role</Label>
            <Select v-model="inviteForm.role">
              <SelectTrigger class="w-full"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem v-for="r in ROLES" :key="r" :value="r">{{ label(r) }}</SelectItem></SelectContent>
            </Select>
          </div>
          <template v-if="!unrestrictedRole(inviteForm.role)">
            <div class="flex items-center gap-2">
              <Checkbox id="invite-all" v-model="inviteForm.all" />
              <Label for="invite-all">All projects, including future ones</Label>
            </div>
            <fieldset v-if="!inviteForm.all" class="max-h-48 space-y-2 overflow-y-auto rounded-md border p-3">
              <legend class="px-1 text-xs text-muted-foreground">Only these projects</legend>
              <div v-for="p in projects.data.value?.data ?? []" :key="p.id" class="flex items-center gap-2">
                <Checkbox :id="`ip-${p.id}`" :model-value="inviteForm.ids.includes(p.id)" @update:model-value="(v) => toggleInvite(p.id, v === true)" />
                <Label :for="`ip-${p.id}`" class="font-normal">{{ p.name }}</Label>
              </div>
            </fieldset>
          </template>
          <ErrorState v-if="sendInvite.error.value" :error="sendInvite.error.value" />
          <DialogFooter><Button type="submit" :disabled="sendInvite.isPending.value">{{ sendInvite.isPending.value ? 'Sending…' : 'Send invitation' }}</Button></DialogFooter>
        </form>
      </template>
    </DialogContent>
  </Dialog>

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
