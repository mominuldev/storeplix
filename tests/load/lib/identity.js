/**
 * Synthetic shoppers. Pure, so `node --test` covers it.
 *
 * IPs come from 198.18.0.0/15 (RFC 2544 benchmarking), which is never routed. Browsing uses 198.18.0.0/16 and checkout
 * uses 198.19.0.0/16, so the two can't share a per-IP limit.
 */
export function shopperIp(kind, n) {
  const i = n % 65536;
  return `198.${kind === 'checkout' ? 19 : 18}.${i >> 8}.${i & 255}`;
}

/**
 * A different Bangladeshi mobile number per checkout, in the normalised form the storefront sends to the API
 * (`normalizeBdPhone()` → `8801XXXXXXXXX`). `seed` (0–99 999 999) keeps runs apart. No SMS is ever sent: load:seed
 * refuses to run unless the SMS driver is fake/log (PHASE-9C §5.1).
 */
export function shopperPhone(seed, n) {
  return `88017${String((seed + n) % 1e8).padStart(8, '0')}`;
}

/**
 * `lt-{runId}-{n}`: matches the storefront's IDEMPOTENCY_KEY_RE (`[A-Za-z0-9-]{16,64}`) and the API's
 * (`[A-Za-z0-9_-]{8,64}`), and lets the correctness check find this run's orders (`orders.idempotency_key`).
 */
export function idempotencyKey(runId, n) {
  if (!/^[a-z0-9]{6,40}$/.test(String(runId))) throw new Error('run id must be 6-40 lower-case letters or digits');
  return `lt-${runId}-${String(n).padStart(6, '0')}`;
}
