<script setup lang="ts">
import PageHeader from '@/components/app/PageHeader.vue';
import AdminAdministrators from '@/components/app/AdminAdministrators.vue';
import AdminActivity from '@/components/app/AdminActivity.vue';
</script>

<template>
  <PageHeader title="Accounts" description="Everyone with an account on this installation, and who administers it." />
  <AdminAdministrators />
  <AdminActivity />
</template>
