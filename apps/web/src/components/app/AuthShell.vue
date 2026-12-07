<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { useBranding } from '@/stores/branding';

defineProps<{ title: string; subtitle: string }>();
const store = useBranding();
const { branding } = storeToRefs(store);
</script>

<template>
  <div class="grid min-h-dvh place-items-center bg-[radial-gradient(ellipse_at_top,var(--accent),transparent_60%)] px-4">
    <div class="w-full max-w-sm">
      <div class="mb-6 flex items-center gap-2">
        <template v-if="store.wordmark">
          <img :src="store.wordmark.light" class="h-11 w-auto dark:hidden" :alt="branding.productName" />
          <img :src="store.wordmark.dark" class="hidden h-11 w-auto dark:block" :alt="branding.productName" />
        </template>
        <template v-else>
          <img :src="store.logo" class="h-8 max-w-40 object-contain" alt="" />
          <span class="text-lg font-semibold tracking-tight">{{ branding.productName }}</span>
        </template>
      </div>
      <p v-if="branding.loginMessage" class="mb-4 whitespace-pre-line text-sm text-muted-foreground">{{ branding.loginMessage }}</p>
      <div class="rounded-xl border bg-card p-6 shadow-sm">
        <h1 class="text-lg font-semibold">{{ title }}</h1>
        <p class="mt-1 text-sm text-muted-foreground">{{ subtitle }}</p>
        <div class="mt-5"><slot /></div>
      </div>
      <p v-if="branding.supportUrl || branding.supportEmail" class="mt-4 text-center text-xs text-muted-foreground">
        Need help?
        <a v-if="branding.supportUrl" :href="branding.supportUrl" target="_blank" rel="noopener" class="underline underline-offset-4">Support</a>
        <a v-else :href="`mailto:${branding.supportEmail}`" class="underline underline-offset-4">{{ branding.supportEmail }}</a>
      </p>
    </div>
  </div>
</template>
