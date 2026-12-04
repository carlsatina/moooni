import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, hotp, newTotpSecret, otpauthUri, totpStep, verifyTotp } from '../src/totp.ts';

// RFC 6238 appendix B (SHA-1 seed); the RFC lists 8-digit codes, authenticators show the last 6.
const SEED = Buffer.from('12345678901234567890', 'ascii');
const VECTORS: [number, string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

describe('totp', () => {
  it('matches the RFC 6238 test vectors', () => {
    for (const [t, code] of VECTORS) expect(hotp(SEED, totpStep(t * 1000), 8)).toBe(code);
    // RFC 4226 appendix D, counter 0..2.
    expect([0, 1, 2].map((c) => hotp(SEED, c))).toEqual(['755224', '287082', '359152']);
  });

  it('round-trips base32 (RFC 4648 vectors)', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('mzxw 6ytb-oi').toString()).toBe('foobar');
    expect(base32Decode(newTotpSecret())).toHaveLength(20);
  });

  it('accepts ±1 step, once', () => {
    const secret = base32Encode(SEED);
    const now = 1111111111_000;
    const code = hotp(SEED, totpStep(now) - 1);
    const step = verifyTotp(secret, code, now);
    expect(step).toBe(totpStep(now) - 1);
    expect(verifyTotp(secret, code, now, { afterStep: step })).toBeNull();
    expect(verifyTotp(secret, hotp(SEED, totpStep(now) - 2), now)).toBeNull();
    expect(verifyTotp(secret, '12345', now)).toBeNull();
  });

  it('builds an otpauth URI', () => {
    expect(otpauthUri('Moooni', 'a@b.test', 'ABC')).toBe('otpauth://totp/Moooni%3Aa%40b.test?secret=ABC&issuer=Moooni&algorithm=SHA1&digits=6&period=30');
  });
});
