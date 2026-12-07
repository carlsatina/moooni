<script setup lang="ts">
import { reactive, ref, watch } from 'vue';
import { ApiError, api, csrfToken, unwrap } from '@/lib/api';
import { useBranding, type Branding } from '@/stores/branding';
import ErrorState from '@/components/app/ErrorState.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';

/** White-label settings of the installation (ADR 0031); super administrators only. */
const store = useBranding();
const fields = reactive({ productName: '', primaryColor: '', supportUrl: '', supportEmail: '', loginMessage: '', showPoweredBy: true });
watch(
  () => store.branding,
  (b) =>
    Object.assign(fields, {
      productName: b.productName,
      primaryColor: b.primaryColor ?? '',
      supportUrl: b.supportUrl ?? '',
      supportEmail: b.supportEmail ?? '',
      loginMessage: b.loginMessage ?? '',
      showPoweredBy: b.showPoweredBy,
    }),
  { immediate: true },
);
const busy = ref(false);
const saved = ref(false);
const error = ref<unknown>(null);
const opt = (v: string) => (v.trim() ? v.trim() : null);

async function run(fn: () => Promise<Branding>) {
  busy.value = true;
  saved.value = false;
  error.value = null;
  try {
    store.set(await fn());
    saved.value = true;
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
const save = () =>
  run(() =>
    unwrap(
      api.PUT('/api/v1/admin/branding', {
        body: {
          productName: fields.productName.trim(),
          primaryColor: opt(fields.primaryColor),
          supportUrl: opt(fields.supportUrl),
          supportEmail: opt(fields.supportEmail),
          loginMessage: opt(fields.loginMessage),
          showPoweredBy: fields.showPoweredBy,
        },
      }),
    ),
  );

/** Images go up as the raw request body, typed by the file. */
const upload = (kind: 'logo' | 'favicon', file: File | undefined) =>
  file &&
  run(async () => {
    const type = file.type === 'image/vnd.microsoft.icon' ? 'image/x-icon' : file.type;
    const res = await fetch(`/api/v1/admin/branding/assets/${kind}`, { method: 'PUT', body: file, headers: { 'content-type': type, 'x-csrf-token': csrfToken() ?? '' } });
    const body = await res.json().catch(() => undefined);
    if (!res.ok) throw new ApiError(res.status, body);
    return body as Branding;
  });
const removeAsset = (kind: 'logo' | 'favicon') => run(() => unwrap(api.DELETE('/api/v1/admin/branding/assets/{kind}', { params: { path: { kind } } })));
const KINDS = ['logo', 'favicon'] as const;
const pickColor = (e: Event) => (fields.primaryColor = (e.target as HTMLInputElement).value);
const fileOf = (e: Event) => (e.target as HTMLInputElement).files?.[0];
</script>

<template>
  <section class="rounded-xl border bg-card p-5" aria-labelledby="branding-title">
    <h2 id="branding-title" class="font-semibold">Branding</h2>
    <p class="mt-1 text-sm text-muted-foreground">Name, colors and images shown to everyone on this installation, on the login page and in notifications.</p>
    <form class="mt-4 grid gap-4 md:grid-cols-2" @submit.prevent="save">
      <div class="space-y-1.5">
        <Label for="b-name">Product name</Label>
        <Input id="b-name" v-model="fields.productName" required maxlength="60" />
      </div>
      <div class="space-y-1.5">
        <Label for="b-color">Primary color</Label>
        <div class="flex gap-2">
          <input type="color" :value="fields.primaryColor || '#5b4ee6'" class="h-9 w-12 cursor-pointer rounded border bg-background" aria-label="Pick primary color" @input="pickColor" />
          <Input id="b-color" v-model="fields.primaryColor" placeholder="Default theme" maxlength="7" class="w-32" />
        </div>
      </div>
      <div class="space-y-1.5">
        <Label for="b-url">Support link</Label>
        <Input id="b-url" v-model="fields.supportUrl" type="url" placeholder="For example, help.example.com" />
      </div>
      <div class="space-y-1.5">
        <Label for="b-mail">Support e-mail</Label>
        <Input id="b-mail" v-model="fields.supportEmail" type="email" placeholder="support@example.com" />
      </div>
      <div class="space-y-1.5 md:col-span-2">
        <Label for="b-login">Login page message</Label>
        <Textarea id="b-login" v-model="fields.loginMessage" maxlength="500" rows="2" placeholder="For example: Use your company account." />
      </div>
      <div class="flex items-center gap-2 md:col-span-2">
        <Checkbox id="b-powered" v-model="fields.showPoweredBy" />
        <Label for="b-powered">Show "Powered by Moooni" in the sidebar</Label>
      </div>
      <div class="flex items-center gap-3 md:col-span-2">
        <Button type="submit" :disabled="busy">Save branding</Button>
        <span v-if="saved" class="text-sm text-success" role="status">Saved</span>
      </div>
    </form>

    <div class="mt-6 grid gap-4 border-t pt-4 md:grid-cols-2">
      <div v-for="kind in KINDS" :key="kind" class="space-y-2">
        <Label :for="`b-${kind}`">{{ kind === 'logo' ? 'Logo' : 'Favicon' }}</Label>
        <div class="flex items-center gap-3">
          <img :src="(kind === 'logo' ? store.branding.logoUrl : store.branding.faviconUrl) ?? (kind === 'logo' ? '/brand/mark.png' : '/favicon.png')" class="h-10 max-w-40 rounded border bg-background object-contain p-1" :alt="`Current ${kind}`" />
          <Button v-if="kind === 'logo' ? store.branding.logoUrl : store.branding.faviconUrl" variant="ghost" size="sm" :disabled="busy" @click="removeAsset(kind)">Use default</Button>
        </div>
        <input :id="`b-${kind}`" type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon,.ico" class="block text-sm" :disabled="busy" @change="upload(kind, fileOf($event))" />
        <p class="text-xs text-muted-foreground">PNG, JPEG, WebP, SVG or ICO, up to 512 KiB.</p>
      </div>
    </div>
    <ErrorState v-if="error" :error="error" class="mt-3" />
  </section>
</template>
