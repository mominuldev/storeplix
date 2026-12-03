/**
 * PHASE-9C §4.1: settings for the shared Redis ISR/data cache. Pure (no Next, no Redis) so next.config.ts, the cache
 * handler, the revalidate route and unit tests share one reading of the environment.
 *
 * This file and its siblings are loaded twice: bundled into the app (route handler) and imported natively by Node as
 * Next's `cacheHandler` (type stripping). So: relative imports with a `.ts` extension, erasable TypeScript only.
 */

export const DEFAULT_MAX_TTL_SECONDS = 86_400;
export const MIN_MAX_TTL_SECONDS = 60;
export const MAX_MAX_TTL_SECONDS = 604_800;
/** Budget for one cache operation (one pipelined round trip, connect wait included). */
export const OP_TIMEOUT_MS = 250;
/** Encoded entries above this are never stored (Next's own fetch-cache limit). */
export const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
/** Key namespace in the cache Redis. */
export const KEY_PREFIX = 'spsf';

export interface SharedCacheSettings {
  url: string;
  maxTtlSeconds: number;
}

type Env = Readonly<Record<string, string | undefined>>;

/** `STOREFRONT_CACHE_REDIS_URL` trimmed; empty or not a redis URL = shared cache off (Next's default cache). */
export function sharedCacheUrl(env: Env = process.env): string | null {
  const url = (env.STOREFRONT_CACHE_REDIS_URL ?? '').trim();
  return /^rediss?:\/\/./i.test(url) ? url : null;
}

/** `STOREFRONT_CACHE_MAX_TTL`: whole seconds, default 86400, clamped to 60–604800. */
export function maxTtlSeconds(env: Env = process.env): number {
  const raw = (env.STOREFRONT_CACHE_MAX_TTL ?? '').trim();
  if (!/^\d{1,9}$/.test(raw)) return DEFAULT_MAX_TTL_SECONDS;
  return Math.min(MAX_MAX_TTL_SECONDS, Math.max(MIN_MAX_TTL_SECONDS, Number(raw)));
}

export function readSharedCacheSettings(env: Env = process.env): SharedCacheSettings | null {
  const url = sharedCacheUrl(env);
  return url ? { url, maxTtlSeconds: maxTtlSeconds(env) } : null;
}

const BUILD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A build id that is safe inside a Redis key, or null. */
export function validBuildId(raw: string | null | undefined): string | null {
  const id = (raw ?? '').trim();
  return BUILD_ID_RE.test(id) ? id : null;
}

/**
 * `STOREFRONT_BUILD_ID` for `generateBuildId`: lets separately built images of one release (same git sha) share
 * cache entries. Unset = Next's random id, which is shared only by replicas running the same `.next` output.
 */
export function configuredBuildId(env: Env = process.env): string | null {
  return validBuildId(env.STOREFRONT_BUILD_ID);
}
