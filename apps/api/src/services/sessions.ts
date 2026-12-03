import type { PrismaClient } from '@moooni/database';
import { randomToken, sha256Hex } from '@moooni/shared';

export const SESSION_COOKIE = 'moooni_session';

export async function createSession(
  prisma: PrismaClient,
  userId: string,
  ttlHours: number,
  meta: { ip: string; userAgent: string | undefined },
): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
  const token = randomToken(48);
  const csrfToken = randomToken(32);
  const expiresAt = new Date(Date.now() + ttlHours * 3_600_000);
  await prisma.session.create({
    data: {
      id: sha256Hex(token),
      userId,
      csrfToken,
      expiresAt,
      ip: meta.ip,
      userAgent: meta.userAgent?.slice(0, 512) ?? null,
    },
  });
  return { token, csrfToken, expiresAt };
}
