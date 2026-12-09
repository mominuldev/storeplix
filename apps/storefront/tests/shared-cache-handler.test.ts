import { afterEach, describe, expect, it } from 'vitest';
import type { CacheValue } from '@/lib/shared-cache/codec';
import { createSharedCacheRuntime, entryTtlSeconds, isShareable, SharedCacheHandler, type SharedCacheRuntime } from '@/lib/shared-cache/handler';
import type { CacheLogger, CacheOp, CacheProblem } from '@/lib/shared-cache/log';
import { entryKey, hashKey, REGISTRY_KEY, RETIRE_AFTER_MS, SharedCacheStore, tagKey } from '@/lib/shared-cache/store';
import { FakeRedis } from './stubs/fake-redis';

/** PHASE-9C §7 SF: the shared Redis cache handler against an in-memory Redis (see shared-cache-redis.test.ts for a real one). */

class RecordingLog implements CacheLogger {
  problems: string[] = [];
  problem(op: CacheOp, reason: CacheProblem) {
    this.problems.push(`${op}:${reason}`);
  }
}

interface Replica {
  rt: SharedCacheRuntime;
  log: RecordingLog;
  /** A fresh handler, as Next constructs one per request. */
  handler: () => SharedCacheHandler;
}

function replica(
  redis: FakeRedis,
  buildId = 'build-a',
  opts: { maxTtl?: number; timeoutMs?: number; getBudgetMs?: number; clock?: () => number } = {},
): Replica {
  const log = new RecordingLog();
  const store = new SharedCacheStore(redis.transport(opts.timeoutMs ?? 250), buildId, opts.clock ?? Date.now);
  const rt = createSharedCacheRuntime(store, log, opts.maxTtl ?? 86_400, opts.clock ?? Date.now, opts.getBudgetMs ?? 250);
  return { rt, log, handler: () => new SharedCacheHandler({}, rt) };
}

const b64 = (s: string) => Buffer.from(s).toString('base64');

function fetchValue(body: string, headers: Record<string, string> = { 'content-type': 'application/json' }): CacheValue {
  return { kind: 'FETCH', data: { headers, body: b64(body), url: 'http://api/api/v1/storefront/config', status: 200 }, revalidate: 300 };
}

const fetchGet = (tags: string[], softTags: string[] = []) => ({ kind: 'FETCH' as const, tags, softTags });
const fetchSet = (tags: string[]) => ({ fetchCache: true as const, tags });

/** get (a miss, unless `overwrite`) → set in one "request", like patch-fetch does. */
async function fill(r: Replica, key: string, value: CacheValue, tags: string[], softTags: string[] = [], overwrite = false) {
  const h = r.handler();
  const found = await h.get(key, fetchGet(tags, softTags));
  if (!overwrite) expect(found).toBeNull();
  await h.set(key, value, fetchSet(tags));
}

async function bodyOf(r: Replica, key: string, tags: string[], softTags: string[] = []): Promise<string | null> {
  const hit = await r.handler().get(key, fetchGet(tags, softTags));
  if (!hit || hit.value.kind !== 'FETCH') return null;
  return Buffer.from(hit.value.data.body, 'base64').toString();
}

describe('shared cache handler: storage', () => {
  it('stores a fetch entry under spsf:{buildId}:e:{sha256(key)} with a TTL and serves it back', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k1', fetchValue('v1'), ['store:a.localhost']);
    const key = `spsf:build-a:e:${hashKey('k1')}`;
    expect(entryKey('build-a', 'k1')).toBe(key);
    expect(redis.strings.has(key)).toBe(true);
    expect(redis.ttlSeconds(key)).toBe(86_400);
    expect(await bodyOf(r, 'k1', ['store:a.localhost'])).toBe('v1');
  });

  it('registers the build before reading TIME in the lookup pipeline', async () => {
    const redis = new FakeRedis();
    await replica(redis).handler().get('k', fetchGet(['t']));
    const names = redis.commands.map((c) => c[0]);
    expect(names.slice(0, 3)).toEqual(['ZADD', 'TIME', 'GET']);
    expect(redis.commands[0]).toEqual(['ZADD', REGISTRY_KEY, 'GT', expect.any(String), 'build-a']);
  });

  it('caps the TTL at STOREFRONT_CACHE_MAX_TTL and follows a shorter Next expiry', async () => {
    expect(entryTtlSeconds(undefined, 86_400)).toBe(86_400);
    expect(entryTtlSeconds({ revalidate: 60, expire: 300 }, 86_400)).toBe(300);
    expect(entryTtlSeconds({ revalidate: 60, expire: 31_536_000 }, 86_400)).toBe(86_400);
    expect(entryTtlSeconds({ revalidate: false, expire: undefined }, 3_600)).toBe(3_600);
    expect(entryTtlSeconds({ revalidate: 0, expire: undefined }, 3_600)).toBe(0);

    const redis = new FakeRedis();
    const r = replica(redis, 'build-a', { maxTtl: 600 });
    const h = r.handler();
    await h.get('/route-cache/APP_PAGE/x/$/p', { kind: 'APP_PAGE', isFallback: false });
    await h.set('/route-cache/APP_PAGE/x/$/p', appPage(), { cacheControl: { revalidate: 60, expire: 31_536_000 } });
    expect(redis.ttlSeconds(entryKey('build-a', '/route-cache/APP_PAGE/x/$/p'))).toBe(600);
  });

  it('never gives tag markers or the build registry a TTL', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k1', fetchValue('v1'), ['store:a.localhost']);
    await r.rt.invalidate(['store:a.localhost'], { expire: 0 });
    expect(redis.ttlSeconds(tagKey('build-a', 'store:a.localhost'))).toBe(-1);
    expect(redis.ttlSeconds(REGISTRY_KEY)).toBe(-1);
    for (const key of redis.strings.keys()) expect(redis.ttlSeconds(key)).toBeGreaterThan(0);
  });

  it('does not store entries over 2 MB and drops the older copy', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'big', fetchValue('small'), ['t']);
    await fill(r, 'big', fetchValue('x'.repeat(1_600_000)), ['t'], [], true); // base64 → > 2 MB encoded
    expect(redis.strings.has(entryKey('build-a', 'big'))).toBe(false);
    expect(r.log.problems).toContain('set:oversized');
  });

  it('a corrupt or unknown stored value is a miss', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    for (const raw of ['{not json', JSON.stringify({ v: 99 }), JSON.stringify({ v: 1, s: 1, t: [], c: null, d: { k: 'NOPE' } })]) {
      redis.strings.set(entryKey('build-a', 'k'), { value: raw, expiresAtMs: null });
      expect(await r.handler().get('k', fetchGet([]))).toBeNull();
    }
    expect(r.log.problems).toContain('get:corrupt');
  });

  it('a value of another kind than the lookup asks for is a miss (Next would throw an invariant)', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k', fetchValue('v'), []);
    expect(await r.handler().get('k', { kind: 'APP_PAGE', isFallback: false })).toBeNull();
  });

  it('set(key, null) and a set without a preceding lookup remove the entry instead of storing', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k', fetchValue('v'), []);
    await r.handler().set('k', fetchValue('v2'), fetchSet([])); // no get in this request: start unknown
    expect(redis.strings.has(entryKey('build-a', 'k'))).toBe(false);
    await fill(r, 'k', fetchValue('v3'), []);
    const h = r.handler();
    await h.get('k', fetchGet([]));
    await h.set('k', null, fetchSet([]));
    expect(redis.strings.has(entryKey('build-a', 'k'))).toBe(false);
  });
});

describe('shared cache handler: personal responses (S383)', () => {
  it.each([
    ['private, no-store', { 'cache-control': 'private, no-store' }],
    ['no-store', { 'Cache-Control': 'no-store' }],
    ['set-cookie', { 'set-cookie': 'sp_cart=abc' }],
  ])('refuses a fetch response with %s and removes an older copy', async (_name, headers) => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k', fetchValue('public'), ['store:a']);
    await fill(r, 'k', fetchValue('personal', headers), ['store:a'], [], true);
    expect(redis.strings.has(entryKey('build-a', 'k'))).toBe(false);
  });

  it('keeps the API default `no-cache, private` (public storefront responses carry it)', () => {
    expect(isShareable(fetchValue('x', { 'cache-control': 'no-cache, private' }))).toBe(true);
  });

  it('refuses page/route responses that set a cookie', () => {
    expect(isShareable({ kind: 'APP_ROUTE', body: Buffer.from('x'), status: 200, headers: { 'set-cookie': ['a=b'] } })).toBe(false);
    expect(isShareable(appPage({ 'x-next-cache-tags': 'a' }))).toBe(true);
  });
});

function appPage(headers: Record<string, string> = { 'x-next-cache-tags': 'store:a.localhost,_N_T_/layout' }): CacheValue {
  return {
    kind: 'APP_PAGE',
    html: '<p>hi</p>',
    rscData: Buffer.from([0, 1, 2, 255]),
    status: 200,
    postponed: undefined,
    headers,
    segmentData: new Map([['/_tree', Buffer.from('tree')]]),
  };
}

describe('shared cache handler: invalidation', () => {
  it('revalidateTag(tag, { expire: 0 }) expires entries carrying that explicit tag, and only those', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'a', fetchValue('A1'), ['store:a.localhost']);
    await fill(r, 'b', fetchValue('B1'), ['store:b.localhost']);
    await r.handler().revalidateTag('store:a.localhost', { expire: 0 });
    expect(await bodyOf(r, 'a', ['store:a.localhost'])).toBeNull();
    expect(await bodyOf(r, 'b', ['store:b.localhost'])).toBe('B1');
    // A fetch that starts after the invalidation is cached normally again.
    await fill(r, 'a', fetchValue('A2'), ['store:a.localhost']);
    expect(await bodyOf(r, 'a', ['store:a.localhost'])).toBe('A2');
  });

  it('honours implicit (soft) tags passed to get', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k', fetchValue('v'), ['store:a'], ['_N_T_/layout', '_N_T_/products/x']);
    await r.rt.invalidate(['_N_T_/products/x']);
    expect(await bodyOf(r, 'k', ['store:a'], ['_N_T_/layout', '_N_T_/products/x'])).toBeNull();
  });

  it('honours tags stored with the entry even when the lookup does not name them (pages: x-next-cache-tags)', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    const key = '/route-cache/APP_PAGE/h/$/';
    const h = r.handler();
    await h.get(key, { kind: 'APP_PAGE', isFallback: false });
    await h.set(key, appPage(), { cacheControl: { revalidate: 300, expire: undefined } });
    const hit = await r.handler().get(key, { kind: 'APP_PAGE', isFallback: false });
    expect(hit?.value).toEqual(appPage());
    expect(hit?.cacheControl).toEqual({ revalidate: 300, expire: undefined });
    await r.rt.invalidate(['store:a.localhost'], { expire: 0 });
    expect(await r.handler().get(key, { kind: 'APP_PAGE', isFallback: false })).toBeNull();
  });

  it('a stale-only invalidation (profile with a later expire) serves stale, then expires at that time', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k', fetchValue('v'), ['t']);
    await r.rt.invalidate(['t'], { expire: 60 });
    const stale = await r.handler().get('k', fetchGet(['t']));
    expect(stale?.lastModified).toBe(1); // Next: age > revalidate → stale-while-revalidate
    redis.timeUs += 61_000_000;
    expect(await r.handler().get('k', fetchGet(['t']))).toBeNull();
  });

  it('no durations (legacy revalidateTag) = expire now', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k', fetchValue('v'), ['t']);
    await r.rt.invalidate(['t']);
    expect(await bodyOf(r, 'k', ['t'])).toBeNull();
  });

  it('in-flight race: a fetch that started before an invalidation but is stored after it is a miss', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    const inflight = r.handler();
    expect(await inflight.get('k', fetchGet(['store:a']))).toBeNull(); // fetch starts (reads old data)
    await r.rt.invalidate(['store:a'], { expire: 0 }); // merchant publishes
    await inflight.set('k', fetchValue('old'), fetchSet(['store:a'])); // old response lands afterwards
    expect(redis.strings.has(entryKey('build-a', 'k'))).toBe(true);
    expect(await bodyOf(r, 'k', ['store:a'])).toBeNull();
  });

  it('an invalidation in the same microsecond as the lookup counts as after it (miss)', async () => {
    const redis = new FakeRedis();
    redis.freezeTime = true;
    const r = replica(redis);
    await fill(r, 'k', fetchValue('v'), ['t']);
    await r.rt.invalidate(['t'], { expire: 0 });
    expect(await bodyOf(r, 'k', ['t'])).toBeNull();
  });

  it('uses the earliest lookup of a key in one request as the start', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    const h = r.handler();
    await h.get('k', fetchGet(['t']));
    await r.rt.invalidate(['t'], { expire: 0 });
    await h.get('k', fetchGet(['t'])); // later lookup must not move the start forward
    await h.set('k', fetchValue('old'), fetchSet(['t']));
    expect(await bodyOf(r, 'k', ['t'])).toBeNull();
  });

  it('markers only move forward (ZADD GT): an older concurrent write cannot hide a newer invalidation', async () => {
    const redis = new FakeRedis();
    const key = tagKey('build-a', 't');
    redis.run(['ZADD', key, 'GT', '200', 'x']);
    redis.run(['ZADD', key, 'GT', '100', 'x']);
    expect(redis.run(['ZSCORE', key, 'x'])).toBe('200');
  });

  it('replica clocks do not matter: ordering and age come from Redis TIME', async () => {
    const redis = new FakeRedis();
    const skewed = replica(redis, 'build-a', { clock: () => Date.now() + 3_600_000 });
    const behind = replica(redis, 'build-a', { clock: () => Date.now() - 3_600_000 });
    await fill(skewed, 'k', fetchValue('v'), ['t']);
    const hit = await behind.handler().get('k', fetchGet(['t']));
    expect(hit && Date.now() - hit.lastModified).toBeLessThan(1_000);
    await behind.rt.invalidate(['t'], { expire: 0 });
    expect(await bodyOf(skewed, 'k', ['t'])).toBeNull();
  });
});

describe('shared cache handler: replicas and builds', () => {
  it('two handlers (two replicas) on one Redis agree on entries and invalidations', async () => {
    const redis = new FakeRedis();
    const one = replica(redis);
    const two = replica(redis);
    await fill(one, 'k', fetchValue('v1'), ['store:a']);
    expect(await bodyOf(two, 'k', ['store:a'])).toBe('v1');
    await two.rt.invalidate(['store:a'], { expire: 0 });
    expect(await bodyOf(one, 'k', ['store:a'])).toBeNull();
    expect(await bodyOf(two, 'k', ['store:a'])).toBeNull();
  });

  it('builds never read each other’s entries', async () => {
    const redis = new FakeRedis();
    await fill(replica(redis, 'old'), 'k', fetchValue('old build'), []);
    expect(await bodyOf(replica(redis, 'new'), 'k', [])).toBeNull();
  });

  it('rolling deploy: an invalidation received by the new build also reaches the old build', async () => {
    const redis = new FakeRedis();
    const oldBuild = replica(redis, 'old');
    const newBuild = replica(redis, 'new');
    await fill(oldBuild, 'k', fetchValue('old'), ['store:a']);
    await newBuild.rt.invalidate(['store:a'], { expire: 0 });
    expect(redis.zsets.has(tagKey('old', 'store:a'))).toBe(true);
    expect(await bodyOf(oldBuild, 'k', ['store:a'])).toBeNull();
  });

  it('a build that only looked something up is already registered (its in-flight fetch is covered)', async () => {
    const redis = new FakeRedis();
    const fresh = replica(redis, 'fresh');
    const h = fresh.handler();
    await h.get('k', fetchGet(['store:a'])); // first ever operation of this build
    await replica(redis, 'other').rt.invalidate(['store:a'], { expire: 0 });
    await h.set('k', fetchValue('old'), fetchSet(['store:a']));
    expect(await bodyOf(fresh, 'k', ['store:a'])).toBeNull();
  });

  it('prunes builds silent for longer than any entry can live, keeping live ones', async () => {
    const redis = new FakeRedis();
    const now = Date.now();
    redis.run(['ZADD', REGISTRY_KEY, String(now - RETIRE_AFTER_MS - 1), 'gone']);
    redis.run(['ZADD', tagKey('gone', 'store:a'), '1', 'x']);
    const live = replica(redis, 'live');
    await fill(live, 'k', fetchValue('v'), ['store:a']);
    await live.rt.invalidate(['store:a'], { expire: 0 }); // not sent to the retired build
    expect(redis.zsets.get(tagKey('gone', 'store:a'))?.get('x')).toBe(1);
    await live.rt.store.pruneRetiredBuilds();
    expect(redis.zsets.has(tagKey('gone', 'store:a'))).toBe(false);
    expect(redis.zsets.get(REGISTRY_KEY)?.has('gone')).toBe(false);
    expect(redis.zsets.get(REGISTRY_KEY)?.has('live')).toBe(true);
    expect(redis.zsets.has(tagKey('live', 'store:a'))).toBe(true);
  });
});

describe('shared cache handler: Redis outages (P9C-8)', () => {
  afterEach(() => undefined);

  it('Redis down: reads are misses, writes are dropped, invalidation rejects', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    await fill(r, 'k', fetchValue('v'), ['t']);
    redis.down = true;
    const h = r.handler();
    expect(await h.get('k', fetchGet(['t']))).toBeNull();
    await expect(h.set('k', fetchValue('v2'), fetchSet(['t']))).resolves.toBeUndefined();
    await expect(r.rt.invalidate(['t'], { expire: 0 })).rejects.toThrow('shared cache invalidation failed');
    await expect(h.revalidateTag('t', { expire: 0 })).rejects.toThrow();
    expect(r.log.problems).toEqual(expect.arrayContaining(['get:unavailable', 'invalidate:unavailable']));
  });

  it('a hanging Redis costs at most the operation timeout', async () => {
    const redis = new FakeRedis();
    redis.hang = true;
    const r = replica(redis, 'build-a', { timeoutMs: 50 });
    const t0 = Date.now();
    expect(await r.handler().get('k', fetchGet(['t']))).toBeNull();
    expect(Date.now() - t0).toBeLessThan(250);
    await expect(r.rt.invalidate(['t'], { expire: 0 })).rejects.toThrow();
    expect(r.log.problems).toContain('get:timeout');
  });

  it('a slow Redis: one get (both round trips together) stays within one budget and is a miss, never a hit', async () => {
    const redis = new FakeRedis();
    const r = replica(redis, 'build-a', { getBudgetMs: 100 }); // each round trip alone would fit its own 250 ms
    const key = '/route-cache/APP_PAGE/h/$/';
    const h = r.handler();
    await h.get(key, { kind: 'APP_PAGE', isFallback: false });
    await h.set(key, appPage(), { cacheControl: { revalidate: 300, expire: undefined } });
    expect(await r.handler().get(key, { kind: 'APP_PAGE', isFallback: false })).not.toBeNull(); // fast Redis: a hit

    redis.latencyMs = 60; // a hit on a page needs two round trips (its tags live in the entry): 120 ms > 100 ms
    const t0 = Date.now();
    expect(await r.handler().get(key, { kind: 'APP_PAGE', isFallback: false })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(160);
    expect(r.log.problems).toContain('get:timeout');
  });

  it('a lookup answered after the get deadline is never used as an entry start (in-flight race stays closed)', async () => {
    const redis = new FakeRedis();
    const r = replica(redis, 'build-a', { getBudgetMs: 50 });
    redis.latencyMs = 80;
    const h = r.handler();
    expect(await h.get('k', fetchGet(['store:a']))).toBeNull(); // deadline: Next starts its fetch now
    await new Promise((resolve) => setTimeout(resolve, 60)); // the late lookup lands in Redis/the handler meanwhile
    redis.latencyMs = 0;
    await h.set('k', fetchValue('v'), fetchSet(['store:a']));
    expect(redis.strings.has(entryKey('build-a', 'k'))).toBe(false); // no start known → not stored
  });

  it('a failed marker write (error reply) is a failed invalidation, not a success', async () => {
    const redis = new FakeRedis();
    const r = replica(redis);
    const original = redis.run.bind(redis);
    redis.run = (cmd) => {
      if (cmd[0] === 'ZADD' && cmd[1] !== REGISTRY_KEY) throw new Error('OOM command not allowed');
      return original(cmd);
    };
    await expect(r.rt.invalidate(['t'], { expire: 0 })).rejects.toThrow();
  });
});
