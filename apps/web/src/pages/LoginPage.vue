<script setup lang="ts">
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { useRoute, useRouter } from 'vue-router';
import { KeyRound } from '@lucide/vue';
import { api, unwrap } from '@/lib/api';
import { useAuth } from '@/stores/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import AuthShell from '@/components/app/AuthShell.vue';
import ErrorState from '@/components/app/ErrorState.vue';

const auth = useAuth();
const router = useRouter();
const route = useRoute();
const email = ref('');
const password = ref('');
const busy = ref(false);
const error = ref<unknown>(null);
// Same rule as safeReturnTo on the server: a same-site path without control characters, spaces or backslashes.
const next = computed(() => (typeof route.query.next === 'string' && /^\/(?![/\\])/.test(route.query.next) && !/[\x00-\x20\x7f\\]/.test(route.query.next) ? route.query.next : '/'));

const providers = useQuery({ queryKey: ['auth-providers'], queryFn: () => unwrap(api.GET('/api/v1/auth/providers')), staleTime: Infinity });
const sso = computed(() => providers.data.value?.oidc ?? null);
const ssoHref = computed(() => (sso.value ? `${sso.value.startUrl}?returnTo=${encodeURIComponent(next.value)}` : '#'));
/** With password sign-in disabled the form stays reachable for super administrators (break-glass). */
const showPasswordForm = ref(false);
const passwordForm = computed(() => providers.data.value?.passwordLogin !== false || showPasswordForm.value || !sso.value);

const SSO_ERRORS: Record<string, string> = {
  sso_failed: 'Single sign-on did not complete. Please try again.',
  sso_no_account: 'There is no account for this identity. Ask an administrator to add you.',
  sso_domain: 'Your e-mail domain is not allowed to sign in here.',
  sso_email_unverified: 'Your identity provider has not verified your e-mail address, so it cannot be linked to an account.',
  sso_disabled: 'This account is disabled.',
  sso_rate_limited: 'Too many sign-in attempts from your network. Wait a few minutes and try again.',
};
const NOTICES: Record<string, string> = {
  joined: 'You joined the organization. Sign in to continue.',
  'password-reset': 'Your password is changed and you were signed out everywhere. Sign in with the new password.',
};
const notice = computed(() => (typeof route.query.notice === 'string' ? (NOTICES[route.query.notice] ?? null) : null));
const ssoError = computed(() => (typeof route.query.error === 'string' ? (SSO_ERRORS[route.query.error] ?? SSO_ERRORS.sso_failed) : null));

/** Second step of a password sign-in with two-factor sign-in enabled. */
const mfaToken = ref<string | null>(null);
const code = ref('');

async function submit() {
  busy.value = true;
  error.value = null;
  try {
    if (mfaToken.value) await auth.verifyMfa(mfaToken.value, code.value.trim());
    else {
      const second = await auth.login(email.value, password.value);
      if (second) {
        mfaToken.value = second.mfaToken;
        return;
      }
    }
    router.replace(next.value);
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <AuthShell title="Sign in" subtitle="Unified monitoring for your applications and infrastructure.">
    <p v-if="notice" class="mb-4 rounded-md border bg-muted/50 px-3 py-2 text-sm" role="status">{{ notice }}</p>
    <p v-if="ssoError" class="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">{{ ssoError }}</p>
    <template v-if="sso">
      <Button as="a" :href="ssoHref" class="w-full" :variant="passwordForm ? 'outline' : 'default'">
        <KeyRound class="size-4" /> Sign in with {{ sso.displayName }}
      </Button>
      <div v-if="passwordForm" class="my-4 flex items-center gap-3 text-xs text-muted-foreground">
        <span class="h-px flex-1 bg-border" />or<span class="h-px flex-1 bg-border" />
      </div>
      <button v-else type="button" class="mt-4 w-full text-center text-xs text-muted-foreground underline-offset-4 hover:underline" @click="showPasswordForm = true">
        Administrator sign-in with password
      </button>
    </template>
    <form v-if="mfaToken" class="space-y-4" @submit.prevent="submit">
      <div class="space-y-1.5">
        <Label for="code">Authentication code</Label>
        <Input id="code" v-model="code" inputmode="numeric" autocomplete="one-time-code" required autofocus maxlength="32" />
        <p class="text-xs text-muted-foreground">Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>
      </div>
      <ErrorState v-if="error" :error="error" />
      <Button type="submit" class="w-full" :disabled="busy">{{ busy ? 'Verifying…' : 'Verify' }}</Button>
      <button type="button" class="w-full text-center text-xs text-muted-foreground underline-offset-4 hover:underline" @click="mfaToken = null; code = ''; error = null">Back</button>
    </form>
    <form v-else-if="passwordForm" class="space-y-4" @submit.prevent="submit">
      <div class="space-y-1.5">
        <Label for="email">Email</Label>
        <Input id="email" v-model="email" type="email" autocomplete="username" required :autofocus="!sso" />
      </div>
      <div class="space-y-1.5">
        <div class="flex items-baseline justify-between">
          <Label for="password">Password</Label>
          <a v-if="providers.data.value?.passwordReset" href="/forgot-password" class="text-xs text-muted-foreground underline-offset-4 hover:underline">Forgot password?</a>
        </div>
        <Input id="password" v-model="password" type="password" autocomplete="current-password" required />
      </div>
      <ErrorState v-if="error" :error="error" />
      <Button type="submit" class="w-full" :disabled="busy">{{ busy ? 'Signing in…' : 'Sign in' }}</Button>
    </form>
  </AuthShell>
</template>
