import { AsyncLocalStorage } from 'node:async_hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncrementalCache as IncrementalCacheType } from 'next/dist/server/lib/incremental-cache';
import { buildCommerceRequest } from '@/lib/commerce-request';
import { buildConfigRequest } from '@/lib/config-request';
import { createSharedCacheRuntime, SharedCacheHandler, type SharedCacheRuntime } from '@/lib/shared-cache/handler';
import { createCacheLogger } from '@/lib/shared-cache/log';
import { SharedCacheStore } from '@/lib/shared-cache/store';
import { FakeRedis } from './stubs/fake-redis';

/**
 * PHASE-9C §4.1 / S383 through Next 16.4.6's real code: `IncrementalCache` (next/dist/server/lib/incremental-cache) with
 * this handler as its `CurCacheHandler`, driven by Next's real patched `fetch` (next/dist/server/lib/patch-fetch).
 * Proves: two shops on the same API URL get different keys (the X-Storefront-Host header is part of Next's fetch key);
 * per-visitor requests never reach the handler; an invalidation is seen through Next's own get path.
 */

// Next's server bootstrap provides this global before any of its storages load (next/dist/server/app-render/async-local-storage).
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;
const { IncrementalCache } = await import('next/dist/server/lib/incremental-cache');
const { createPatchedFetcher } = await import('next/dist/server/lib/patch-fetch');
const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external');

const env = { apiUrl: 'http://api.internal', apiKey: 'k', revalidateSeconds: 60 };

let redis: FakeRedis;
let rt: SharedCacheRuntime;
const origin = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
  const host = new Headers(init?.headers).get('X-Storefront-Host');
  return new Response(JSON.stringify({ data: { host, n: origin.mock.calls.length } }), { status: 200, headers: { 'content-type': 'application/json' } });
});

function incrementalCache(): IncrementalCacheType {
  const runtime = rt;
  class Bound extends SharedCacheHandler {
    constructor(ctx: { serverDistDir?: string }) {
      super(ctx, runtime);
    }
  }
  return new IncrementalCache({
    dev: false,
    requestHeaders: {},
    maxMemoryCacheSize: 0,
    flushToDisk: false,
    fetchCacheKeyPrefix: '',
    previewProps: { previewModeId: 'id', previewModeSigningKey: 'sk', previewModeEncryptionKey: 'ek' },
    prerenderManifest: { version: 4, routes: {}, dynamicRoutes: {}, notFoundRoutes: [], preview: { previewModeId: 'id', previewModeSigningKey: 'sk', previewModeEncryptionKey: 'ek' } } as never,
    CurCacheHandler: Bound as never,
  });
}

/** One server request: a work store with a fresh IncrementalCache (Next creates one per request), then flush pending cache writes. */
async function request<T>(fn: (f: typeof fetch) => Promise<T>): Promise<T> {
  const patched = createPatchedFetcher(origin as unknown as typeof fetch, { workAsyncStorage, workUnitAsyncStorage });
  const store = { route: '/[...path]', page: '/[...path]/page', incrementalCache: incrementalCache(), pendingRevalidates: {} as Record<string, Promise<unknown>>, isStaticGeneration: false };
  const out = await workAsyncStorage.run(store as never, () => fn(patched as unknown as typeof fetch));
  await Promise.all(Object.values(store.pendingRevalidates));
  return out;
}

const bodyFor = async (f: typeof fetch, host: string) => {
  const { url, init } = buildConfigRequest(host, null, env);
  return (await (await f(url, init)).json()) as { data: { host: string; n: number } };
};

beforeEach(() => {
  redis = new FakeRedis();
  rt = createSharedCacheRuntime(new SharedCacheStore(redis.transport(), 'build-a'), createCacheLogger(() => undefined), 86_400);
  origin.mockClear();
});

const entryKeys = () => [...redis.strings.keys()].filter((k) => k.startsWith('spsf:build-a:e:'));

describe('shared cache through Next’s real fetch cache', () => {
  it('two hosts on the same API URL get different Next cache keys (and the same host the same key)', async () => {
    const cache = incrementalCache();
    const a = buildConfigRequest('a.localhost', null, env);
    const b = buildConfigRequest('b.localhost', null, env);
    expect(a.url).toBe(b.url);
    const keyA = await cache.generateCacheKey(a.url, { ...a.init } as never);
    const keyB = await cache.generateCacheKey(b.url, { ...b.init } as never);
    const keyA2 = await cache.generateCacheKey(a.url, { ...buildConfigRequest('a.localhost', null, env).init } as never);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(keyA2);
  });

  it('stores one entry per host and never serves one shop’s response to another', async () => {
    expect((await request((f) => bodyFor(f, 'a.localhost'))).data.host).toBe('a.localhost');
    expect((await request((f) => bodyFor(f, 'b.localhost'))).data.host).toBe('b.localhost');
    expect(origin).toHaveBeenCalledTimes(2);
    expect(entryKeys()).toHaveLength(2);

    // Second round: both served from Redis, each with its own body.
    expect((await request((f) => bodyFor(f, 'a.localhost'))).data).toEqual({ host: 'a.localhost', n: 1 });
    expect((await request((f) => bodyFor(f, 'b.localhost'))).data).toEqual({ host: 'b.localhost', n: 2 });
    expect(origin).toHaveBeenCalledTimes(2);
  });

  it('an invalidation of store:{host} is seen through Next’s get path for that host only', async () => {
    await request((f) => bodyFor(f, 'a.localhost'));
    await request((f) => bodyFor(f, 'b.localhost'));
    await rt.invalidate(['store:a.localhost'], { expire: 0 });
    expect((await request((f) => bodyFor(f, 'a.localhost'))).data.n).toBe(3); // refetched
    expect((await request((f) => bodyFor(f, 'b.localhost'))).data.n).toBe(2); // still cached
    expect(origin).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['preview config (sp_preview)', () => buildConfigRequest('a.localhost', 'preview-token', env)],
    ['cart', () => buildCommerceRequest('/storefront/cart', 'a.localhost', { cache: { kind: 'public', revalidate: 300 }, cartToken: 'cart-token' }, env)],
    ['order', () => buildCommerceRequest('/storefront/orders/01J', 'a.localhost', { cache: { kind: 'public', revalidate: 300 }, orderToken: 'order-token' }, env)],
    ['checkout', () => buildCommerceRequest('/storefront/checkout', 'a.localhost', { method: 'POST', body: { a: 1 }, cache: { kind: 'no-store' }, idempotencyKey: 'idem' }, env)],
    ['availability', () => buildCommerceRequest('/storefront/products/x/availability', 'a.localhost', { cache: { kind: 'no-store' } }, env)],
  ])('%s requests never reach the cache handler', async (_name, build) => {
    const { url, init } = build();
    await request(async (f) => (await f(url, init)).text());
    await request(async (f) => (await f(url, init)).text());
    expect(origin).toHaveBeenCalledTimes(2);
    expect(redis.commands).toEqual([]);
  });
});
