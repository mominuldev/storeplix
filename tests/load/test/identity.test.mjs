// Synthetic shopper data: benchmark-range IPs, valid normalised BD numbers, keys both apps accept.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { idempotencyKey, shopperIp, shopperPhone } from '../lib/identity.js';

describe('identity', () => {
  it('IPs stay inside 198.18.0.0/15 and browse/checkout never share one', () => {
    for (const n of [0, 1, 255, 256, 65535, 65536, 123456]) {
      assert.match(shopperIp('browse', n), /^198\.18\.\d{1,3}\.\d{1,3}$/);
      assert.match(shopperIp('checkout', n), /^198\.19\.\d{1,3}\.\d{1,3}$/);
      for (const part of shopperIp('browse', n).split('.')) assert.ok(Number(part) <= 255);
    }
    assert.notEqual(shopperIp('checkout', 1), shopperIp('checkout', 2));
  });

  it('phones are what the storefront sends (normalizeBdPhone) and differ per checkout', () => {
    const bdMsisdn = /^8801[3-9]\d{8}$/; // apps/storefront/lib/checkout-form.ts, Phone::bdMsisdn
    for (const [seed, n] of [[0, 0], [99_999_999, 1], [12_345_678, 500]]) assert.match(shopperPhone(seed, n), bdMsisdn);
    assert.notEqual(shopperPhone(7, 1), shopperPhone(7, 2));
  });

  it('idempotency keys pass both the storefront and the API rule', () => {
    const key = idempotencyKey('mq3k1x9zab12', 42);
    assert.equal(key, 'lt-mq3k1x9zab12-000042');
    assert.match(key, /^[A-Za-z0-9-]{16,64}$/); // storefront IDEMPOTENCY_KEY_RE
    assert.match(key, /^[A-Za-z0-9_-]{8,64}$/); // API IdempotencyGuard
    assert.throws(() => idempotencyKey('bad_run', 1));
    assert.throws(() => idempotencyKey("x'; drop", 1));
  });
});
