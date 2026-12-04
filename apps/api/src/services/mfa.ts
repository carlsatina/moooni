import { randomBytes } from 'node:crypto';
import type { PrismaClient, User } from '@moooni/database';
import { SecretBox, base32Encode, randomToken, sha256Hex, verifyTotp } from '@moooni/shared';

export const RECOVERY_CODES = 10;
export const CHALLENGE_TTL_MS = 5 * 60_000;
export const CHALLENGE_ATTEMPTS = 5;

const normalizeRecovery = (code: string) => code.toLowerCase().replace(/[^a-z2-7]/g, '');
/** Ten 50-bit codes shaped `xxxxx-xxxxx`. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODES }, () => {
    const s = base32Encode(randomBytes(7)).slice(0, 10).toLowerCase();
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  });
}

export async function replaceRecoveryCodes(prisma: PrismaClient, userId: string): Promise<string[]> {
  const codes = newRecoveryCodes();
  await prisma.$transaction([
    prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
    prisma.mfaRecoveryCode.createMany({ data: codes.map((c) => ({ userId, codeHash: sha256Hex(normalizeRecovery(c)) })) }),
  ]);
  return codes;
}

/**
 * Checks a second factor for a user with TOTP enabled: a 6-digit authenticator code (each code works once) or an
 * unused recovery code (used up by this call). Both updates are conditional, so two concurrent uses of one code
 * cannot both succeed.
 */
export async function verifySecondFactor(prisma: PrismaClient, box: SecretBox, user: User, code: string): Promise<'totp' | 'recovery' | null> {
  const c = code.trim();
  if (/^\d{6}$/.test(c)) {
    if (!user.totpSecret) return null;
    const step = verifyTotp(box.decrypt(user.totpSecret), c, Date.now(), { afterStep: user.totpLastStep });
    if (step === null) return null;
    const { count } = await prisma.user.updateMany({
      where: { id: user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
      data: { totpLastStep: step },
    });
    return count ? 'totp' : null;
  }
  const n = normalizeRecovery(c);
  if (n.length !== 10) return null;
  const { count } = await prisma.mfaRecoveryCode.updateMany({
    where: { userId: user.id, codeHash: sha256Hex(n), usedAt: null },
    data: { usedAt: new Date() },
  });
  return count ? 'recovery' : null;
}

/** Starts the second step of a password sign-in; returns the token the client sends back with the code. */
export async function createChallenge(prisma: PrismaClient, userId: string): Promise<string> {
  const token = randomToken(32);
  await prisma.mfaChallenge.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.mfaChallenge.create({ data: { id: sha256Hex(token), userId, expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) } });
  return token;
}
