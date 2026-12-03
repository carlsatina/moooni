import { describe, expect, it } from 'vitest';
import type { ErrorData } from '@moooni/telemetry-schema';
import { groupError, normalizeFilename, normalizeMessage } from '../src/errors/fingerprint.ts';

const err = (over: Partial<ErrorData['exceptions'][number]> = {}, extra: Partial<ErrorData> = {}): ErrorData => ({
  exceptions: [
    {
      type: 'TypeError',
      value: "Cannot read properties of undefined (reading 'id')",
      stacktrace: {
        frames: [
          { filename: 'https://cdn.example.com/assets/vendor.1a2b3c4d.js', function: 'callHook', lineno: 1, colno: 9999, in_app: false },
          { filename: 'https://shop.example.com/assets/app.3f9a1c2b.js?v=2', function: 'Object.loadCart', lineno: 10, colno: 5, in_app: true },
          { filename: 'https://shop.example.com/assets/app.3f9a1c2b.js', function: 'async renderCart', lineno: 22, colno: 7, in_app: true },
        ],
      },
      ...over,
    },
  ],
  ...extra,
});

describe('error grouping', () => {
  it('groups the same error across releases, hosts, build hashes and line numbers', () => {
    const a = groupError(err());
    const b = groupError(
      err({
        stacktrace: {
          frames: [
            { filename: 'https://cdn2.example.com/assets/vendor.ffffeeee.js', function: 'callHook', lineno: 3, colno: 1, in_app: false },
            { filename: 'https://staging.example.com/assets/app.99887766.js', function: 'loadCart', lineno: 400, colno: 1, in_app: true },
            { filename: 'https://staging.example.com/assets/app.99887766.js', function: 'renderCart', lineno: 900, colno: 2, in_app: true },
          ],
        },
      }),
    );
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(a.strategy).toBe('stacktrace');
    expect(a.title).toBe("TypeError: Cannot read properties of undefined (reading 'id')");
    expect(a.culprit).toBe('renderCart in assets/app.js');
  });

  it('separates different code paths and exception types', () => {
    const a = groupError(err());
    const other = err();
    other.exceptions[0]!.stacktrace!.frames[2]!.function = 'renderCheckout';
    expect(groupError(other).fingerprint).not.toBe(a.fingerprint);
    expect(groupError(err({ type: 'RangeError' })).fingerprint).not.toBe(a.fingerprint);
  });

  it('falls back to a normalized message without usable frames', () => {
    const a = groupError(err({ value: 'User 42 not found (id 7f3c2a10-0000-4000-8000-000000000001)', stacktrace: undefined }));
    const b = groupError(err({ value: 'User 7 not found (id 11111111-2222-4333-8444-555555555555)', stacktrace: undefined }));
    expect(a.strategy).toBe('message');
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(groupError(err({ value: 'Order 1 not found', stacktrace: undefined })).fingerprint).not.toBe(a.fingerprint);
  });

  it('supports fingerprint overrides with {{default}}', () => {
    const custom = groupError(err({}, { fingerprint: ['payment-gateway-timeout'] }));
    expect(custom.strategy).toBe('custom');
    expect(groupError(err({ type: 'X' }, { fingerprint: ['payment-gateway-timeout'] })).fingerprint).toBe(custom.fingerprint);
    const split = groupError(err({}, { fingerprint: ['{{default}}', 'tenant-a'] }));
    expect(split.fingerprint).not.toBe(groupError(err()).fingerprint);
    expect(split.fingerprint).not.toBe(groupError(err({}, { fingerprint: ['{{default}}', 'tenant-b'] })).fingerprint);
  });

  it('normalizes file names and messages', () => {
    expect(normalizeFilename('webpack:///./src/components/Cart.vue?abc')).toBe('src/components/Cart.vue');
    expect(normalizeFilename('/srv/releases/2026-12-01/app/node_modules/pg/lib/client.js')).toBe('node_modules/pg/lib/client.js');
    expect(normalizeFilename('/srv/releases/v42/app/dist/server/routes.js')).toBe('dist/server/routes.js');
    expect(normalizeFilename('https://x.com/assets/index-BkH2x_9a.js')).toBe('assets/index.js');
    expect(normalizeMessage('Timeout after 3000ms calling https://api.x.com/v1?id=9 for bob@x.com')).toBe('Timeout after <n>ms calling <url> for <email>');
  });
});
