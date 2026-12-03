<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuth } from '@/stores/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import AuthShell from '@/components/app/AuthShell.vue';
import ErrorState from '@/components/app/ErrorState.vue';

const auth = useAuth();
const router = useRouter();
const form = reactive({ name: '', email: '', password: '', organizationName: '' });
const busy = ref(false);
const error = ref<unknown>(null);

async function submit() {
  busy.value = true;
  error.value = null;
  try {
    await auth.setup(form);
    router.replace('/projects');
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AuthShell title="Welcome — let’s set things up" subtitle="Create the first administrator account and your organization.">
    <form class="space-y-4" @submit.prevent="submit">
      <div class="space-y-1.5"><Label for="name">Your name</Label><Input id="name" v-model="form.name" required autofocus /></div>
      <div class="space-y-1.5"><Label for="email">Email</Label><Input id="email" v-model="form.email" type="email" autocomplete="username" required /></div>
      <div class="space-y-1.5">
        <Label for="password">Password</Label>
        <Input id="password" v-model="form.password" type="password" autocomplete="new-password" minlength="12" required />
        <p class="text-xs text-muted-foreground">At least 12 characters. A passphrase works well.</p>
      </div>
      <div class="space-y-1.5"><Label for="org">Organization name</Label><Input id="org" v-model="form.organizationName" required /></div>
      <ErrorState v-if="error" :error="error" />
      <Button type="submit" class="w-full" :disabled="busy">{{ busy ? 'Creating…' : 'Create administrator' }}</Button>
    </form>
  </AuthShell>
</template>
