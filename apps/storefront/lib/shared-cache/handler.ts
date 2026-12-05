import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_ENTRY_BYTES, OP_TIMEOUT_MS, readSharedCacheSettings, validBuildId } from './config.ts';
import { encodeEntry, decodeEntry, type CacheControl, type CacheValue, type OutgoingHeaders } from './codec.ts';
import { classifyError, createCacheLogger, type CacheLogger } from './log.ts';
import { registerSharedCacheInvalidator, type InvalidationDurations } from './registry.ts';
import { SharedCacheStore, verdictFor } from './store.ts';
import { createRedisTransport, SharedCacheTimeout, withTimeout } from './transport.ts';

/**
 * PHASE-9C §4.1: Next 16.4.6 `cacheHandler` (singular) backed by the storefront cache Redis.
 *
 * Which API: the storefront has no `'use cache'`; tagged `fetch` entries (`next: { tags, revalidate }`) and ISR/route
 * responses go through `IncrementalCache`, whose storage is the `cacheHandler` class (node_modules/next/dist/docs/01-app/
 * 03-api-reference/05-config/01-next-config-js/incrementalCacheHandlerPath.md; `cacheHandlers` (plural) is only for
 * `'use cache'`, cacheHandlers.md). next.config.ts sets it only when STOREFRONT_CACHE_REDIS_URL is set, never during
 * `next build`, together with `cacheMaxMemorySize: 0`.
 *
 * Facts from the installed source (next/dist/server/lib/incremental-cache/index.js unless noted):
 * - A new handler is constructed per request; module state is shared (one connection per process).
 * - FETCH `get` receives `ctx.tags` (the fetch's explicit tags) and `ctx.softTags` (the page's implicit `_N_T_…` tags);
 *   page/route `get` receives no tags, theirs are in `value.headers['x-next-cache-tags']`. Both are checked here.
 * - After `get`, Next also consults the in-process `tagsManifest` (tags-manifest.external.js). With this handler on,
 *   nothing writes it: the file-system cache isn't used and the built-in 'use cache' handler is a no-op at
 *   `cacheMaxMemorySize: 0` (next/dist/server/lib/cache-handlers/default.js). So no replica holds private tag state.
 * - `get` errors are not caught by Next (patch-fetch awaits it bare): every failure here returns null (a miss).
 * - `set` errors are caught and logged by Next with the key/URL, so failures are swallowed (and logged redacted) here.
 * - `lastModified` drives Next's own revalidate/expire timing; it is translated from Redis time to this process's clock
 *   so replica clock skew does not change it. A tag that is stale (not expired) returns `lastModified: 1`, which Next
 *   treats as stale-while-revalidate.
 */

type GetContext =
  | { kind: 'FETCH'; tags?: string[]; softTags?: string[] }
  | { kind: 'APP_PAGE' | 'APP_ROUTE' | 'PAGES' | 'IMAGE'; isFallback?: boolean; isRoutePPREnabled?: boolean };
type SetContext = { fetchCache: true; tags?: string[] } | { fetchCache?: false; cacheControl?: CacheControl };

export interface HandlerResult {
  lastModified: number;
  value: CacheValue;
  cacheControl?: CacheControl;
}

export interface SharedCacheRuntime {
  store: SharedCacheStore;
  log: CacheLogger;
  maxTtlSeconds: number;
  /** Budget for one whole `get` (all its round trips together). */
  opTimeoutMs: number;
  invalidate(tags: readonly string[], durations?: InvalidationDurations): Promise<void>;
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1_000;
const MAX_PENDING_STARTS = 1_000;

export function createSharedCacheRuntime(
  store: SharedCacheStore,
  log: CacheLogger,
  maxTtlSeconds: number,
  clock: () => number = Date.now,
  opTimeoutMs: number = OP_TIMEOUT_MS,
): SharedCacheRuntime {
  let lastPrune = 0;
  return {
    store,
    log,
    maxTtlSeconds,
    opTimeoutMs,
    async invalidate(tags, durations) {
      try {
        await store.invalidate(tags, durations);
      } catch (error) {
        log.problem('invalidate', classifyError(error));
        // Fixed message and no `cause`: the driver's error may name the Redis address. It was classified and logged above.
        // eslint-disable-next-line preserve-caught-error
        throw new Error('shared cache invalidation failed');
      }
      if (clock() - lastPrune >= PRUNE_INTERVAL_MS) {
        lastPrune = clock();
        void store.pruneRetiredBuilds().catch((error: unknown) => log.problem('prune', classifyError(error)));
      }
    },
  };
}

// ---------- process-wide runtime (one Redis connection per process) ----------

const RUNTIMES = Symbol.for('storeplix.storefront.sharedCacheRuntimes');
const LOGGER = Symbol.for('storeplix.storefront.sharedCacheLogger');
type Globals = { [RUNTIMES]?: Map<string, SharedCacheRuntime>; [LOGGER]?: CacheLogger };

function processLogger(): CacheLogger {
  const g = globalThis as Globals;
  return (g[LOGGER] ??= createCacheLogger());
}

/** `.next/BUILD_ID` next to the server dir Next hands every handler; identical on every replica of one build output. */
const buildIds = new Map<string, string | null>();
export function readBuildId(serverDistDir: string | undefined): string | null {
  if (!serverDistDir) return null;
  const known = buildIds.get(serverDistDir);
  if (known !== undefined) return known;
  let id: string | null;
  try {
    id = validBuildId(readFileSync(path.join(serverDistDir, '..', 'BUILD_ID'), 'utf8'));
  } catch {
    id = null;
  }
  // A build output never changes under a running server; read once per process (handlers are created per request).
  buildIds.set(serverDistDir, id);
  return id;
}

function processRuntime(ctx: { serverDistDir?: string }): SharedCacheRuntime | null {
  // Defence in depth: next.config.ts never sets the handler for `next build`, and a build must never need Redis.
  if (process.env.NEXT_PHASE === 'phase-production-build') return null;
  const settings = readSharedCacheSettings();
  if (!settings) return null;
  const log = processLogger();
  const buildId = readBuildId(ctx.serverDistDir);
  if (!buildId) {
    log.problem('config', 'build_id');
    return null;
  }
  const g = globalThis as Globals;
  const runtimes = (g[RUNTIMES] ??= new Map());
  const id = `${buildId}\n${settings.maxTtlSeconds}\n${settings.url}`;
  let runtime = runtimes.get(id);
  if (!runtime) {
    const created = createSharedCacheRuntime(new SharedCacheStore(createRedisTransport(settings.url, log), buildId), log, settings.maxTtlSeconds);
    runtimes.set(id, created);
    registerSharedCacheInvalidator({ invalidateTags: (tags, durations) => created.invalidate(tags, durations) });
    runtime = created;
  }
  return runtime;
}

// ---------- entry rules ----------

function headerValue(headers: OutgoingHeaders | Record<string, string> | undefined, name: string): string {
  if (!headers) return '';
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  const value = found?.[1];
  return Array.isArray(value) ? value.join(',') : value === undefined ? '' : String(value);
}

function responseHeaders(value: CacheValue): OutgoingHeaders | Record<string, string> | undefined {
  switch (value.kind) {
    case 'FETCH':
      return value.data.headers;
    case 'APP_PAGE':
    case 'APP_ROUTE':
    case 'PAGES':
      return value.headers;
    default:
      return undefined;
  }
}

/**
 * S383 defence in depth. Per-visitor fetches are `cache: 'no-store'` and never reach a cache handler (patch-fetch
 * only calls the incremental cache for a cacheable `revalidate`), but a value whose response says `no-store` or sets a
 * cookie is refused here too (the API marks cart, checkout, order, preview and suspended responses `private, no-store`).
 */
export function isShareable(value: CacheValue): boolean {
  const headers = responseHeaders(value);
  if (headerValue(headers, 'set-cookie') !== '') return false;
  return !/(^|[\s,])no-store($|[\s,;=])/i.test(headerValue(headers, 'cache-control'));
}

function storedTags(value: CacheValue, ctx: SetContext): string[] {
  if (ctx.fetchCache === true) return [...new Set([...(ctx.tags ?? []), ...(value.kind === 'FETCH' ? (value.tags ?? []) : [])])];
  const header = headerValue(responseHeaders(value), 'x-next-cache-tags');
  return header ? [...new Set(header.split(',').filter(Boolean))] : [];
}

/** Next's expiry (response `expire`; fetch and other entries have none) capped at STOREFRONT_CACHE_MAX_TTL. 0 = don't store. */
export function entryTtlSeconds(cacheControl: CacheControl | undefined, maxTtlSeconds: number): number {
  if (!cacheControl) return maxTtlSeconds;
  if (cacheControl.revalidate === 0 || cacheControl.expire === 0) return 0;
  const expire = typeof cacheControl.expire === 'number' && cacheControl.expire > 0 ? cacheControl.expire : maxTtlSeconds;
  return Math.max(1, Math.floor(Math.min(expire, maxTtlSeconds)));
}

function kindMatches(ctxKind: GetContext['kind'], valueKind: CacheValue['kind']): boolean {
  if (ctxKind === 'PAGES') return valueKind === 'PAGES' || valueKind === 'REDIRECT';
  return ctxKind === valueKind;
}

// ---------- the handler Next instantiates ----------

export class SharedCacheHandler {
  readonly #runtime: SharedCacheRuntime | null;
  /** Redis TIME of this request's lookup per key: the start of the fetch/render whose result `set` stores. */
  readonly #starts = new Map<string, number>();

  constructor(ctx: { serverDistDir?: string } = {}, runtime?: SharedCacheRuntime | null) {
    this.#runtime = runtime === undefined ? processRuntime(ctx) : runtime;
  }

  /**
   * One deadline for the whole lookup (QA S1): a hit may need a second round trip for tags stored inside the entry, and
   * both together stay within `opTimeoutMs` (250 ms). Past the deadline the answer is a miss, never a hit. The lookup's
   * Redis TIME is remembered as a start only if it arrived before the deadline, so it always precedes the fetch Next
   * starts after this returns (the in-flight-race guarantee).
   */
  async get(key: string, ctx: GetContext): Promise<HandlerResult | null> {
    const rt = this.#runtime;
    if (!rt) return null;
    const deadline = Date.now() + rt.opTimeoutMs;
    try {
      return await withTimeout(this.#lookup(rt, key, ctx, deadline), rt.opTimeoutMs);
    } catch (error) {
      rt.log.problem('get', classifyError(error));
      return null;
    }
  }

  async #lookup(rt: SharedCacheRuntime, key: string, ctx: GetContext, deadline: number): Promise<HandlerResult | null> {
    const askTags = ctx.kind === 'FETCH' ? [...(ctx.tags ?? []), ...(ctx.softTags ?? [])] : [];
    const lookup = await rt.store.lookup(key, askTags);
    if (Date.now() >= deadline) throw new SharedCacheTimeout();
    this.#rememberStart(key, lookup.nowUs);
    if (lookup.raw === null) return null;
    const entry = decodeEntry(lookup.raw);
    if (!entry) {
      rt.log.problem('get', 'corrupt');
      return null;
    }
    if (!kindMatches(ctx.kind, entry.value.kind)) return null;
    const tags = [...new Set([...askTags, ...entry.tags])];
    await rt.store.markersFor(tags, lookup.markers);
    if (Date.now() >= deadline) throw new SharedCacheTimeout();
    const verdict = verdictFor(entry.startUs, lookup.nowUs, tags, lookup.markers);
    if (verdict === 'expired') return null;
    const ageMs = Math.max(0, (lookup.nowUs - entry.startUs) / 1_000);
    return {
      lastModified: verdict === 'stale' ? 1 : Date.now() - ageMs,
      value: entry.value,
      ...(entry.cacheControl ? { cacheControl: entry.cacheControl } : {}),
    };
  }

  async set(key: string, data: CacheValue | null, ctx: SetContext): Promise<void> {
    const rt = this.#runtime;
    if (!rt) return;
    const startUs = this.#starts.get(key);
    this.#starts.delete(key);
    try {
      const fetchEntry = ctx.fetchCache === true;
      // No lookup start (e.g. Redis was down at lookup time): the fetch may predate an invalidation, so don't store,
      // and drop any older copy rather than keep serving it.
      if (data === null || startUs === undefined || fetchEntry !== (data.kind === 'FETCH') || !isShareable(data)) {
        await rt.store.remove(key);
        return;
      }
      const cacheControl = ctx.fetchCache === true ? undefined : ctx.cacheControl;
      const ttl = entryTtlSeconds(cacheControl, rt.maxTtlSeconds);
      const encoded = ttl > 0 ? encodeEntry({ startUs, tags: storedTags(data, ctx), cacheControl, value: data }) : null;
      if (encoded === null) {
        await rt.store.remove(key);
        return;
      }
      if (Buffer.byteLength(encoded, 'utf8') > MAX_ENTRY_BYTES) {
        rt.log.problem('set', 'oversized');
        await rt.store.remove(key);
        return;
      }
      await rt.store.write(key, encoded, ttl);
    } catch (error) {
      rt.log.problem('set', classifyError(error));
    }
  }

  /** Called by Next for `revalidateTag`/`revalidatePath` outside /api/revalidate. Rejects when Redis did not confirm. */
  async revalidateTag(tags: string | string[], durations?: InvalidationDurations): Promise<void> {
    const rt = this.#runtime;
    if (!rt) return;
    await rt.invalidate(typeof tags === 'string' ? [tags] : tags, durations);
  }

  resetRequestCache(): void {}

  #rememberStart(key: string, nowUs: number): void {
    const known = this.#starts.get(key);
    if (known !== undefined) this.#starts.set(key, Math.min(known, nowUs));
    else if (this.#starts.size < MAX_PENDING_STARTS) this.#starts.set(key, nowUs);
  }
}

export default SharedCacheHandler;
