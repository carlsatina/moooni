<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { useRouter } from 'vue-router';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import AuthShell from '@/components/app/AuthShell.vue';
import ErrorState from '@/components/app/ErrorState.vue';

const props = defineProps<{ token: string }>();
const auth = useAuth();
const router = useRouter();
const invitation = useQuery({
  queryKey: ['invitation', props.token],
  queryFn: () => unwrap(api.GET('/api/v1/auth/invitations/{token}', { params: { path: { token: props.token } } })),
  retry: false,
  staleTime: Infinity,
});
const inv = computed(() => invitation.data.value);
const role = computed(() => (inv.value ? inv.value.role.replace('ORGANIZATION_', '').toLowerCase() : ''));
/** Signed in as someone else: joining would still go to the invited address, so say whose invitation it is. */
const otherAccount = computed(() => !!auth.me && !!inv.value && auth.me.user.email !== inv.value.email);

const form = reactive({ name: '', password: '' });
const busy = ref(false);
const error = ref<unknown>(null);

async function accept() {
  busy.value = true;
  error.value = null;
  try {
    const needsSignIn = await auth.acceptInvitation(props.token, inv.value?.accountExists ? {} : { name: form.name, ...(inv.value?.passwordAllowed ? { password: form.password } : {}) });
    if (needsSignIn) {
      if (auth.me) await auth.logout();
      router.replace({ path: '/login', query: { notice: 'joined' } });
    } else router.replace('/');
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AuthShell v-if="invitation.isPending.value" title="Invitation" subtitle="Checking the link…" />
  <AuthShell v-else-if="!inv" title="This link does not work" subtitle="It is invalid, already used or expired. Ask the person who invited you for a new one.">
    <Button as="a" href="/login" variant="outline" class="w-full">Go to sign in</Button>
  </AuthShell>
  <AuthShell
    v-else
    :title="`Join ${inv.organizationName}`"
    :subtitle="`${inv.invitedBy ? `${inv.invitedBy} invited` : 'You are invited:'} ${inv.email} as ${role}.`"
  >
    <p v-if="otherAccount" class="mb-4 rounded-md border bg-muted/50 px-3 py-2 text-sm">
      You are signed in as {{ auth.me?.user.email }}. This invitation is for {{ inv.email }}; accepting it signs you out so you can sign in as {{ inv.email }}.
    </p>
    <form class="space-y-4" @submit.prevent="accept">
      <template v-if="inv.accountExists">
        <p class="text-sm text-muted-foreground">You already have an account with this address. Accept, then sign in as usual.</p>
      </template>
      <template v-else>
        <div class="space-y-1.5"><Label for="name">Your name</Label><Input id="name" v-model="form.name" required maxlength="100" autocomplete="name" autofocus /></div>
        <div v-if="inv.passwordAllowed" class="space-y-1.5">
          <Label for="password">Choose a password</Label>
          <Input id="password" v-model="form.password" type="password" autocomplete="new-password" minlength="12" required />
          <p class="text-xs text-muted-foreground">At least 12 characters. A passphrase works well.</p>
        </div>
        <p v-else class="text-sm text-muted-foreground">You will sign in with single sign-on, using {{ inv.email }}.</p>
      </template>
      <ErrorState v-if="error" :error="error" />
      <Button type="submit" class="w-full" :disabled="busy">{{ busy ? 'Joining…' : inv.accountExists ? `Join ${inv.organizationName}` : 'Create account and join' }}</Button>
    </form>
  </AuthShell>
</template>
