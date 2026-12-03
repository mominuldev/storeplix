import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CacheValue } from '@/lib/shared-cache/codec';
import { createSharedCacheRuntime, SharedCacheHandler } from '@/lib/shared-cache/handler';
import { createCacheLogger } from '@/lib/shared-cache/log';
import { entryKey, REGISTRY_KEY, SharedCacheStore, tagKey } from '@/lib/shared-cache/store';
import { createRedisTransport } from '@/lib/shared-cache/transport';

/**
 * PHASE-9C §4.1 against a REAL Redis (the production transport). Opt-in: set SF_CACHE_TEST_REDIS_URL to a throwaway
 * Redis ≥ 6.2 (e.g. redis:7 with --maxmemory-policy volatile-lru). Skipped otherwise: a skip is "not run", not a pass.
 */
const url = process.env.SF_CACHE_TEST_REDIS_URL ?? '';

const silent = createCacheLogger(() => undefined);
function replica(buildId: string, redisUrl = url) {
  const transport = createRedisTransport(redisUrl, silent);
  const store = new SharedCacheStore(transport, buildId);
  const rt = createSharedCacheRuntime(store, silent, 86_400);
  return { transport, rt, handler: () => new SharedCacheHandler({}, rt) };
}

const value = (body: string): CacheValue => ({
  kind: 'FETCH',
  data: { headers: {}, body: Buffer.from(body).toString('base64'), url: 'http://api/x', status: 200 },
  revalidate: 300,
});

async function warm(r: ReturnType<typeof replica>) {
  // The transport connects lazily; reads never wait for a connection, so give it a moment.
  for (let i = 0; i < 50; i += 1) {
    try {
      await r.transport.exec([['PING']]);
      return;
    } catch {
      await new Promise((res) => setTimeout(res, 20));
    }
  }
  throw new Error('test Redis not reachable');
}

describe.skipIf(!url)('shared cache on a real Redis', () => {
  it('round trip, TTLs, invalidation across two replicas and builds, in-flight race', async () => {
    const build = `t${randomUUID().slice(0, 8)}`;
    const one = replica(build);
    const two = replica(build);
    const oldBuild = replica(`${build}old`);
    await Promise.all([warm(one), warm(two), warm(oldBuild)]);

    const h = one.handler();
    expect(await h.get('k', { kind: 'FETCH', tags: ['store:a'] })).toBeNull();
    await h.set('k', value('v1'), { fetchCache: true, tags: ['store:a'] });
    const hit = await two.handler().get('k', { kind: 'FETCH', tags: ['store:a'] });
    expect(hit?.value).toEqual(value('v1'));

    const ttl = await one.transport.exec([['TTL', entryKey(build, 'k')]]);
    expect(ttl[0]).toBeGreaterThan(86_000);

    const oh = oldBuild.handler();
    await oh.get('k', { kind: 'FETCH', tags: ['store:a'] });
    await oh.set('k', value('old'), { fetchCache: true, tags: ['store:a'] });

    const inflight = two.handler();
    await inflight.get('k2', { kind: 'FETCH', tags: ['store:a'] });

    await two.rt.invalidate(['store:a'], { expire: 0 });
    const [markerTtl, registryTtl] = await one.transport.exec([['TTL', tagKey(build, 'store:a')], ['TTL', REGISTRY_KEY]]);
    expect(markerTtl).toBe(-1);
    expect(registryTtl).toBe(-1);

    expect(await one.handler().get('k', { kind: 'FETCH', tags: ['store:a'] })).toBeNull();
    expect(await oldBuild.handler().get('k', { kind: 'FETCH', tags: ['store:a'] })).toBeNull();

    await inflight.set('k2', value('stale'), { fetchCache: true, tags: ['store:a'] });
    expect(await one.handler().get('k2', { kind: 'FETCH', tags: ['store:a'] })).toBeNull();
  });

  it('an unreachable Redis is a fast miss and a failed invalidation', async () => {
    const dead = replica('dead', 'redis://127.0.0.1:1');
    const t0 = Date.now();
    expect(await dead.handler().get('k', { kind: 'FETCH', tags: ['t'] })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(300);
    await expect(dead.rt.invalidate(['t'], { expire: 0 })).rejects.toThrow('shared cache invalidation failed');
  });
});
