<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import ErrorState from '@/components/app/ErrorState.vue';
import CopyButton from '@/components/app/CopyButton.vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/** Two-factor sign-in with an authenticator app (ADR 0029). */
const auth = useAuth();
const qc = useQueryClient();
const status = useQuery({ queryKey: ['mfa'], queryFn: () => unwrap(api.GET('/api/v1/auth/mfa')) });
const st = computed(() => status.data.value);

type Step = 'idle' | 'password' | 'scan' | 'codes' | 'disable' | 'replace';
const step = ref<Step>('idle');
const password = ref('');
const code = ref('');
const setup = ref<{ secret: string; otpauthUri: string } | null>(null);
const codes = ref<string[]>([]);
const busy = ref(false);
const error = ref<unknown>(null);
const grouped = computed(() => setup.value?.secret.match(/.{1,4}/g)?.join(' ') ?? '');

async function run(fn: () => Promise<void>) {
  busy.value = true;
  error.value = null;
  try {
    await fn();
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
const reset = (to: Step = 'idle') => {
  step.value = to;
  password.value = code.value = '';
  error.value = null;
};
const begin = () => (auth.me?.user.hasPassword ? reset('password') : start());
const start = () =>
  run(async () => {
    setup.value = await unwrap(api.POST('/api/v1/auth/mfa/totp/setup', { body: password.value ? { password: password.value } : {} }));
    reset('scan');
  });
const enable = () =>
  run(async () => {
    codes.value = (await unwrap(api.POST('/api/v1/auth/mfa/totp/enable', { body: { code: code.value.trim() } }))).recoveryCodes;
    setup.value = null;
    reset('codes');
    await Promise.all([qc.invalidateQueries({ queryKey: ['mfa'] }), auth.refresh()]);
  });
const disable = () =>
  run(async () => {
    await unwrap(api.POST('/api/v1/auth/mfa/totp/disable', { body: { code: code.value.trim() } }));
    reset();
    await Promise.all([qc.invalidateQueries({ queryKey: ['mfa'] }), auth.refresh()]);
  });
const replace = () =>
  run(async () => {
    codes.value = (await unwrap(api.POST('/api/v1/auth/mfa/recovery-codes', { body: { code: code.value.trim() } }))).recoveryCodes;
    reset('codes');
    await qc.invalidateQueries({ queryKey: ['mfa'] });
  });
</script>

<template>
  <section class="rounded-xl border bg-card p-5" aria-labelledby="mfa-title">
    <div class="flex items-center gap-2">
      <h2 id="mfa-title" class="font-semibold">Two-factor sign-in</h2>
      <Badge v-if="st?.enabled" variant="outline">on</Badge>
    </div>
    <ErrorState v-if="status.error.value" :error="status.error.value" class="mt-3" />
    <template v-else-if="st">
      <p v-if="!st.available" class="mt-2 text-sm text-muted-foreground">Not available: the server has no encryption key configured.</p>

      <!-- Recovery codes, shown once -->
      <div v-else-if="step === 'codes'" class="mt-3 space-y-3">
        <p class="text-sm">Save these recovery codes somewhere safe. Each works once if you lose your device; they are not shown again.</p>
        <pre class="rounded-md bg-muted p-3 font-mono text-sm leading-6">{{ codes.join('\n') }}</pre>
        <div class="flex gap-2">
          <CopyButton :text="codes.join('\n')" label="Copy codes" />
          <Button size="sm" @click="reset()">Done</Button>
        </div>
      </div>

      <template v-else-if="!st.enabled">
        <p class="mt-1 text-sm text-muted-foreground">
          Ask for a code from an authenticator app after your password. {{ auth.me?.user.hasPassword ? '' : 'With single sign-on, your identity provider handles this.' }}
        </p>
        <Button v-if="step === 'idle'" class="mt-3" size="sm" :disabled="busy" @click="begin">Set up authenticator app</Button>
        <form v-else-if="step === 'password'" class="mt-3 space-y-3" @submit.prevent="start">
          <div class="space-y-1.5"><Label for="mfa-pw">Confirm your password</Label><Input id="mfa-pw" v-model="password" type="password" autocomplete="current-password" required /></div>
          <div class="flex gap-2"><Button type="submit" size="sm" :disabled="busy">Continue</Button><Button type="button" size="sm" variant="ghost" @click="reset()">Cancel</Button></div>
        </form>
        <form v-else-if="step === 'scan' && setup" class="mt-3 space-y-3" @submit.prevent="enable">
          <p class="text-sm">Add this key to your authenticator app (or open the link on your phone), then enter the code it shows.</p>
          <div class="flex items-center gap-2">
            <code class="rounded bg-muted px-2 py-1 font-mono text-sm tracking-wider">{{ grouped }}</code>
            <CopyButton :text="setup.secret" label="Copy key" />
          </div>
          <a :href="setup.otpauthUri" class="text-sm text-primary underline-offset-4 hover:underline">Open in authenticator app</a>
          <div class="space-y-1.5"><Label for="mfa-code">Code from the app</Label><Input id="mfa-code" v-model="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required class="w-32" /></div>
          <div class="flex gap-2"><Button type="submit" size="sm" :disabled="busy">Turn on</Button><Button type="button" size="sm" variant="ghost" @click="reset(); setup = null">Cancel</Button></div>
        </form>
      </template>

      <template v-else>
        <p class="mt-1 text-sm text-muted-foreground">Sign-in asks for a code from your authenticator app. Recovery codes left: {{ st.recoveryCodesLeft }}.</p>
        <div v-if="step === 'idle'" class="mt-3 flex gap-2">
          <Button size="sm" variant="outline" @click="reset('replace')">New recovery codes</Button>
          <Button size="sm" variant="outline" @click="reset('disable')">Turn off</Button>
        </div>
        <form v-else class="mt-3 space-y-3" @submit.prevent="step === 'disable' ? disable() : replace()">
          <div class="space-y-1.5"><Label for="mfa-confirm">Current code or a recovery code</Label><Input id="mfa-confirm" v-model="code" autocomplete="one-time-code" required maxlength="32" class="w-48" /></div>
          <div class="flex gap-2">
            <Button type="submit" size="sm" :variant="step === 'disable' ? 'destructive' : 'default'" :disabled="busy">{{ step === 'disable' ? 'Turn off' : 'Replace codes' }}</Button>
            <Button type="button" size="sm" variant="ghost" @click="reset()">Cancel</Button>
          </div>
        </form>
      </template>
      <ErrorState v-if="error" :error="error" class="mt-3" />
    </template>
  </section>
</template>
