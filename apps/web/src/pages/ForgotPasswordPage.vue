<script setup lang="ts">
import { ref } from 'vue';
import { api, unwrap } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import AuthShell from '@/components/app/AuthShell.vue';
import ErrorState from '@/components/app/ErrorState.vue';

const email = ref('');
const busy = ref(false);
const sentTo = ref<string | null>(null);
const error = ref<unknown>(null);

async function submit() {
  busy.value = true;
  error.value = null;
  try {
    await unwrap(api.POST('/api/v1/auth/password-reset', { body: { email: email.value } }));
    sentTo.value = email.value;
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AuthShell v-if="sentTo" title="Check your e-mail" :subtitle="`If ${sentTo} has an account, a link to choose a new password is on its way. It works for one hour.`">
    <p class="mb-4 text-sm text-muted-foreground">Nothing after a few minutes? Check the spam folder, or ask an administrator to set a new password for you.</p>
    <Button as="a" href="/login" variant="outline" class="w-full">Back to sign in</Button>
  </AuthShell>
  <AuthShell v-else title="Forgot your password?" subtitle="Enter your account's e-mail address and we'll send you a link to choose a new one.">
    <form class="space-y-4" @submit.prevent="submit">
      <div class="space-y-1.5"><Label for="email">Email</Label><Input id="email" v-model="email" type="email" autocomplete="username" required autofocus /></div>
      <ErrorState v-if="error" :error="error" />
      <Button type="submit" class="w-full" :disabled="busy">{{ busy ? 'Sending…' : 'Send reset link' }}</Button>
      <a href="/login" class="block text-center text-xs text-muted-foreground underline-offset-4 hover:underline">Back to sign in</a>
    </form>
  </AuthShell>
</template>
