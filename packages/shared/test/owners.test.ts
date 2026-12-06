import { describe, expect, it } from 'vitest';
import { findOwner, ownerPatternMatches, ownerSubject, type OwnerRule } from '../src/owners.ts';

describe('issue ownership rules (ADR 0044)', () => {
  it('matches paths from a folder boundary, with * inside one folder and ** across folders', () => {
    const m = (p: string, v: string) => ownerPatternMatches('path', p, v);
    expect(m('src/payments/**', '/srv/app/src/payments/stripe/charge.ts')).toBe(true);
    expect(m('src/payments/*', '/srv/app/src/payments/stripe/charge.ts')).toBe(false);
    expect(m('src/payments/*', 'src/payments/charge.ts')).toBe(true);
    expect(m('payments/**', '/srv/app/src/mypayments/x.ts')).toBe(false); // not mid-folder
    expect(m('payments', '/srv/app/src/mypayments/x.ts')).toBe(true); // no wildcard: contains
    expect(m('*.vue', '/assets/src/components/Cart.vue')).toBe(true);
    expect(m('SRC/Payments/**', 'src/payments/a.ts')).toBe(true); // case-insensitive
    expect(m('src/(a)+/**', 'src/(a)+/x.ts')).toBe(true); // regex characters are literal
  });

  it('matches URLs, types and services whole when there are wildcards', () => {
    expect(ownerPatternMatches('url', '/checkout/*', '/checkout/pay')).toBe(true);
    expect(ownerPatternMatches('url', '/checkout/*', '/shop/checkout/pay')).toBe(false);
    expect(ownerPatternMatches('url', '/api/**', '/api/v1/orders/7')).toBe(true);
    expect(ownerPatternMatches('type', '*Timeout*', 'System.TimeoutException')).toBe(true);
    expect(ownerPatternMatches('type', 'Timeout', 'ReadTimeoutError')).toBe(true);
    expect(ownerPatternMatches('service', 'billing-*', 'billing-worker')).toBe(true);
    expect(ownerPatternMatches('service', 'billing-*', 'api')).toBe(false);
    expect(ownerPatternMatches('url', '', '/x')).toBe(false);
  });

  it('takes what rules look at from an event, and the first matching rule wins', () => {
    const subject = ownerSubject(
      {
        exceptions: [
          {
            type: 'TypeError',
            stacktrace: {
              frames: [
                { filename: 'node_modules/vue/dist/vue.js', in_app: false },
                { filename: 'https://shop.test/assets/src/cart/Cart.vue?v=3', in_app: true },
              ],
            },
          },
        ],
        request: { url: 'https://shop.test/checkout/pay?step=2', route: '/checkout/:step' },
      },
      'storefront',
    );
    expect(subject).toEqual({
      paths: ['/assets/src/cart/Cart.vue', 'node_modules/vue/dist/vue.js'],
      urls: ['/checkout/pay', '/checkout/:step'],
      types: ['TypeError'],
      service: 'storefront',
    });
    const rules: OwnerRule[] = [
      { matchOn: 'service', pattern: 'billing', assigneeId: 'billing-team' },
      { matchOn: 'path', pattern: 'src/cart/**', assigneeId: 'cart-owner' },
      { matchOn: 'url', pattern: '/checkout/*', assigneeId: 'checkout-owner' },
    ];
    expect(findOwner(rules, subject)?.assigneeId).toBe('cart-owner');
    expect(findOwner(rules.slice(2), subject)?.assigneeId).toBe('checkout-owner');
    expect(findOwner(rules.slice(0, 1), subject)).toBeNull();
    expect(findOwner([{ matchOn: 'service', pattern: 'x', assigneeId: 'a' }], { paths: [], urls: [], types: [], service: null })).toBeNull();
  });
});
