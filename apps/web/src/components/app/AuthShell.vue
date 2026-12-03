<script setup lang="ts">
defineProps<{ title: string; subtitle: string }>();
</script>

<template>
  <div class="grid min-h-dvh place-items-center bg-[radial-gradient(ellipse_at_top,var(--accent),transparent_60%)] px-4">
    <div class="w-full max-w-sm">
      <div class="mb-6 flex items-center gap-2">
        <img src="/favicon.svg" class="size-8" alt="" />
        <span class="text-lg font-semibold tracking-tight">Moooni</span>
      </div>
      <div class="rounded-xl border bg-card p-6 shadow-sm">
        <h1 class="text-lg font-semibold">{{ title }}</h1>
        <p class="mt-1 text-sm text-muted-foreground">{{ subtitle }}</p>
        <div class="mt-5"><slot /></div>
      </div>
    </div>
  </div>
</template>
