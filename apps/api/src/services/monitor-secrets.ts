import type { Prisma, PrismaClient } from '@moooni/database';
import type { Logger, SecretBox } from '@moooni/shared';
import { hasSecrets, splitSecrets, type MonitorSecrets } from '@moooni/uptime';

/**
 * Moves request headers and bodies that monitors created before encryption keep in plain `config` into the encrypted
 * `secrets_enc` column. Idempotent; runs at API start when an encryption key is configured.
 */
export async function encryptLegacyMonitorSecrets(prisma: PrismaClient, box: SecretBox, logger: Pick<Logger, 'info'>): Promise<number> {
  const monitors = await prisma.uptimeMonitor.findMany({ where: { kind: 'http' }, select: { id: true, config: true, secretsEnc: true } });
  let moved = 0;
  for (const m of monitors) {
    const { config, secrets: legacy } = splitSecrets(m.config as Record<string, unknown>);
    if (!hasSecrets(legacy) && !('headers' in (m.config as object)) && !('body' in (m.config as object))) continue;
    const current = m.secretsEnc ? (JSON.parse(box.decrypt(m.secretsEnc)) as MonitorSecrets) : {};
    const merged = { ...legacy, ...current };
    await prisma.uptimeMonitor.update({
      where: { id: m.id },
      data: { config: config as Prisma.InputJsonValue, secretsEnc: hasSecrets(merged) ? box.encrypt(JSON.stringify(merged)) : null },
    });
    moved++;
  }
  if (moved) logger.info({ monitors: moved }, 'encrypted request headers and bodies of existing monitors');
  return moved;
}
