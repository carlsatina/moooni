<script setup lang="ts">
import { ref } from 'vue';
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
const password = ref('');
const repeat = ref('');
const busy = ref(false);
const error = ref<unknown>(null);

async function submit() {
  error.value = null;
  if (password.value !== repeat.value) {
    error.value = new Error('The two passwords are not the same.');
    return;
  }
  busy.value = true;
  try {
    await unwrap(api.POST('/api/v1/auth/password-reset/confirm', { body: { token: props.token, password: password.value } }));
    // Every session of the account was signed out, including this browser's.
    await auth.refresh();
    router.replace({ path: '/login', query: { notice: 'password-reset' } });
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AuthShell title="Choose a new password" subtitle="You will be signed out everywhere, then sign in with the new password.">
    <form class="space-y-4" @submit.prevent="submit">
      <div class="space-y-1.5">
        <Label for="password">New password</Label>
        <Input id="password" v-model="password" type="password" autocomplete="new-password" minlength="12" required autofocus />
        <p class="text-xs text-muted-foreground">At least 12 characters. A passphrase works well.</p>
      </div>
      <div class="space-y-1.5"><Label for="repeat">Repeat it</Label><Input id="repeat" v-model="repeat" type="password" autocomplete="new-password" required /></div>
      <ErrorState v-if="error" :error="error" />
      <Button type="submit" class="w-full" :disabled="busy">{{ busy ? 'Saving…' : 'Set new password' }}</Button>
      <a href="/forgot-password" class="block text-center text-xs text-muted-foreground underline-offset-4 hover:underline">Link expired? Ask for a new one</a>
    </form>
  </AuthShell>
</template>
