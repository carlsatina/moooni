<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { api, unwrap, type Channel } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import ErrorState from './ErrorState.vue';

const props = defineProps<{ orgId: string; channel?: Channel | null }>();
const open = defineModel<boolean>('open', { required: true });
const qc = useQueryClient();
const TYPES = [
  { value: 'slack', label: 'Slack', hint: 'Incoming webhook URL (Slack app → Incoming Webhooks).' },
  { value: 'discord', label: 'Discord', hint: 'Channel settings → Integrations → Webhooks → Copy URL.' },
  { value: 'teams', label: 'Microsoft Teams', hint: 'Workflows → "Post to a channel when a webhook request is received" → URL.' },
  { value: 'telegram', label: 'Telegram', hint: 'Create a bot with @BotFather, add it to the chat, and use the chat id (e.g. -1001234567890).' },
  { value: 'email', label: 'E-mail', hint: 'Sent through the server’s SMTP settings (SMTP_URL).' },
  { value: 'webhook', label: 'Webhook', hint: 'JSON POST; with a secret, requests carry X-Moooni-Signature (HMAC-SHA256).' },
] as const;
const f = ref({ name: '', type: 'slack' as string, webhookUrl: '', url: '', secret: '', botToken: '', chatId: '', to: '' });
watch(open, (v) => {
  if (!v) return;
  save.reset();
  f.value = { name: props.channel?.name ?? '', type: props.channel?.type ?? 'slack', webhookUrl: '', url: '', secret: '', botToken: '', chatId: '', to: '' };
});
const hint = computed(() => TYPES.find((t) => t.value === f.value.type)?.hint);
const config = computed(() => {
  const v = f.value;
  if (v.type === 'email') return { to: v.to };
  if (v.type === 'telegram') return { botToken: v.botToken.trim(), chatId: v.chatId.trim() };
  if (v.type === 'webhook') return { url: v.url.trim(), ...(v.secret ? { secret: v.secret } : {}) };
  return { webhookUrl: v.webhookUrl.trim() };
});
const save = useMutation({
  mutationFn: () =>
    props.channel
      ? unwrap(api.PATCH('/api/v1/organizations/{orgId}/channels/{channelId}', { params: { path: { orgId: props.orgId, channelId: props.channel.id } }, body: { name: f.value.name, config: config.value } }))
      : unwrap(api.POST('/api/v1/organizations/{orgId}/channels', { params: { path: { orgId: props.orgId } }, body: { name: f.value.name, type: f.value.type as 'slack', config: config.value } })),
  onSuccess: () => {
    qc.invalidateQueries({ queryKey: ['channels'] });
    open.value = false;
  },
});
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{{ channel ? 'Update channel' : 'New notification channel' }}</DialogTitle>
        <DialogDescription>{{ hint }} Settings are stored encrypted and are not shown again{{ channel ? ' — enter them again to change them' : '' }}.</DialogDescription>
      </DialogHeader>
      <form id="channel-form" class="grid gap-3" @submit.prevent="save.mutate()">
        <div class="grid grid-cols-[1fr_10rem] gap-3">
          <div class="grid gap-1.5"><Label for="c-name">Name</Label><Input id="c-name" v-model="f.name" required maxlength="120" placeholder="#ops-alerts" /></div>
          <div class="grid gap-1.5">
            <Label>Type</Label>
            <Select v-model="f.type" :disabled="!!channel"><SelectTrigger aria-label="Channel type"><SelectValue /></SelectTrigger><SelectContent><SelectItem v-for="t in TYPES" :key="t.value" :value="t.value">{{ t.label }}</SelectItem></SelectContent></Select>
          </div>
        </div>
        <div v-if="['slack', 'discord', 'teams'].includes(f.type)" class="grid gap-1.5"><Label for="c-hook">Webhook URL</Label><Input id="c-hook" v-model="f.webhookUrl" type="url" required autocomplete="off" /></div>
        <template v-if="f.type === 'telegram'">
          <div class="grid gap-1.5"><Label for="c-bot">Bot token</Label><Input id="c-bot" v-model="f.botToken" required autocomplete="off" placeholder="123456:ABC-DEF…" /></div>
          <div class="grid gap-1.5"><Label for="c-chat">Chat id</Label><Input id="c-chat" v-model="f.chatId" required placeholder="-1001234567890" /></div>
        </template>
        <div v-if="f.type === 'email'" class="grid gap-1.5"><Label for="c-to">Recipients (comma separated)</Label><Input id="c-to" v-model="f.to" required placeholder="ops@example.com, oncall@example.com" /></div>
        <template v-if="f.type === 'webhook'">
          <div class="grid gap-1.5"><Label for="c-url">URL</Label><Input id="c-url" v-model="f.url" type="url" required autocomplete="off" /></div>
          <div class="grid gap-1.5"><Label for="c-secret">Signing secret (optional)</Label><Input id="c-secret" v-model="f.secret" autocomplete="off" /></div>
        </template>
        <ErrorState v-if="save.error.value" :error="save.error.value" />
      </form>
      <DialogFooter><Button type="submit" form="channel-form" :disabled="save.isPending.value">{{ channel ? 'Save' : 'Add channel' }}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
