import { REQUEST_ID_HEADER, REQUEST_ID_PATTERN } from '@storeplix/types';
import type { HeaderSource } from './host';

/**
 * PHASE-9A P9A-4 (§3.2): one id per storefront request. `proxy.ts` keeps an inbound `X-Request-Id` that matches
 * `REQUEST_ID_PATTERN` (nginx forwards its own or the client's), else makes a ULID; sets it on the request (server
 * components, route handlers and actions read it back) and on the response. Server-side API calls forward it, so the
 * storefront line, the nginx line and the API/job lines share one id. Pure and runtime-neutral (proxy, node, tests).
 *
 * The id is only ever a log/Sentry field: never a cache key, DB key or part of a URL (S351).
 */

export { REQUEST_ID_HEADER };
/** Lower-case header name as Next exposes it on `headers()`. */
export const REQUEST_ID_HEADER_KEY = REQUEST_ID_HEADER.toLowerCase();

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID (26 chars, Crockford base32: 48-bit ms timestamp + 80 random bits), like the API's ids. */
export function newRequestId(now: number = Date.now()): string {
  let time = '';
  let t = Math.max(0, Math.floor(now));
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let random = '';
  for (let i = 0; i < 16; i++) random += CROCKFORD[bytes[i]! % 32];
  return time + random;
}

/** The value when it is an acceptable id (pattern: 8–64 of `[A-Za-z0-9._-]`), else null — no log injection. */
export function acceptRequestId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return REQUEST_ID_PATTERN.test(v) ? v : null;
}

/** Inbound id when valid, else a fresh one. */
export function requestIdFrom(headers: HeaderSource): string {
  return acceptRequestId(headers.get(REQUEST_ID_HEADER_KEY)) ?? newRequestId();
}

type InitWithNext = RequestInit & { next?: { tags?: string[]; revalidate?: number | false } };

/**
 * True when Next may serve this fetch from its shared data cache. Next keys that cache on every request header, so a
 * per-request id on such a fetch would make every public catalog/config call a cache miss. Those calls go without the
 * header (the API assigns its own id on a miss); every `no-store` call (cart, checkout, preview, inbox …) carries it.
 */
export function isSharedCacheFetch(init: InitWithNext): boolean {
  if (init.cache === 'no-store') return false;
  return Boolean(init.next && (init.next.tags?.length || init.next.revalidate !== undefined));
}

/** `init` with `X-Request-Id` added (same header container shape), unless absent or the fetch is shared-cached. */
export function withRequestId<T extends InitWithNext>(init: T, requestId: string | null): T {
  if (!requestId || isSharedCacheFetch(init)) return init;
  const h = init.headers;
  if (h instanceof Headers) {
    const copy = new Headers(h);
    copy.set(REQUEST_ID_HEADER, requestId);
    return { ...init, headers: copy };
  }
  if (Array.isArray(h)) return { ...init, headers: [...h.filter(([k]) => k.toLowerCase() !== REQUEST_ID_HEADER_KEY), [REQUEST_ID_HEADER, requestId]] };
  return { ...init, headers: { ...(h ?? {}), [REQUEST_ID_HEADER]: requestId } };
}
