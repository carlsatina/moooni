<script setup lang="ts">
import { ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { MoreHorizontal } from '@lucide/vue';
import { api, unwrap, type ApiKey } from '@/lib/api';
import { timeAgo } from '@/lib/format';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import ErrorState from './ErrorState.vue';
import CopyButton from './CopyButton.vue';

defineProps<{ keys: ApiKey[]; canManage: boolean }>();
const qc = useQueryClient();
const error = ref<unknown>(null);
const rotated = ref<string | null>(null);
const confirm = ref<{ key: ApiKey; action: 'revoke' | 'rotate' } | null>(null);

const status = (k: ApiKey) =>
  k.revokedAt ? 'revoked' : k.expiresAt && new Date(k.expiresAt) <= new Date() ? 'expired' : k.expiresAt ? 'expiring' : 'active';

async function run() {
  if (!confirm.value) return;
  const { key, action } = confirm.value;
  error.value = null;
  try {
    if (action === 'revoke') await unwrap(api.POST('/api/v1/api-keys/{keyId}/revoke', { params: { path: { keyId: key.id } } }));
    else rotated.value = (await unwrap(api.POST('/api/v1/api-keys/{keyId}/rotate', { params: { path: { keyId: key.id } }, body: {} }))).token;
    confirm.value = null;
    qc.invalidateQueries({ queryKey: ['api-keys'] });
  } catch (e) {
    error.value = e;
  }
}
</script>

<template>
  <div class="overflow-x-auto rounded-xl border bg-card">
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Type</TableHead>
          <TableHead>Key</TableHead>
          <TableHead>Last used</TableHead>
          <TableHead>Status</TableHead>
          <TableHead class="w-10" />
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow v-for="k in keys" :key="k.id">
          <TableCell class="font-medium">{{ k.name }}</TableCell>
          <TableCell><Badge variant="secondary" class="font-mono text-[10px]">{{ k.type }}</Badge></TableCell>
          <TableCell class="font-mono text-xs text-muted-foreground">{{ k.prefix }}…</TableCell>
          <TableCell class="text-sm text-muted-foreground">{{ timeAgo(k.lastUsedAt) }}</TableCell>
          <TableCell>
            <Badge :variant="status(k) === 'active' ? 'default' : status(k) === 'expiring' ? 'secondary' : 'outline'">{{ status(k) }}</Badge>
          </TableCell>
          <TableCell>
            <DropdownMenu v-if="canManage && !k.revokedAt">
              <DropdownMenuTrigger as-child><Button variant="ghost" size="icon" aria-label="Key actions"><MoreHorizontal class="size-4" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem @select="confirm = { key: k, action: 'rotate' }">Rotate</DropdownMenuItem>
                <DropdownMenuItem class="text-destructive" @select="confirm = { key: k, action: 'revoke' }">Revoke</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </TableCell>
        </TableRow>
        <TableRow v-if="keys.length === 0">
          <TableCell colspan="6" class="py-8 text-center text-sm text-muted-foreground">No keys yet.</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  </div>

  <Dialog :open="!!confirm" @update:open="(v: boolean) => !v && (confirm = null)">
    <DialogContent class="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{{ confirm?.action === 'revoke' ? 'Revoke key' : 'Rotate key' }} “{{ confirm?.key.name }}”?</DialogTitle>
        <DialogDescription>
          {{
            confirm?.action === 'revoke'
              ? 'Clients using this key will be rejected within about 30 seconds.'
              : 'A new key with the same settings is created and this one is revoked immediately.'
          }}
        </DialogDescription>
      </DialogHeader>
      <ErrorState v-if="error" :error="error" />
      <DialogFooter>
        <Button variant="outline" @click="confirm = null">Cancel</Button>
        <Button :variant="confirm?.action === 'revoke' ? 'destructive' : 'default'" @click="run">{{ confirm?.action === 'revoke' ? 'Revoke' : 'Rotate' }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog :open="!!rotated" @update:open="(v: boolean) => !v && (rotated = null)">
    <DialogContent class="sm:max-w-lg">
      <DialogHeader><DialogTitle>New key created</DialogTitle><DialogDescription>Copy it now. It will not be shown again.</DialogDescription></DialogHeader>
      <div class="flex items-center gap-2 rounded-md border bg-muted/50 p-2">
        <code class="min-w-0 flex-1 truncate font-mono text-xs">{{ rotated }}</code>
        <CopyButton v-if="rotated" :text="rotated" />
      </div>
      <DialogFooter><Button @click="rotated = null">Done</Button></DialogFooter>
    </DialogContent>
  </Dialog>
</template>
