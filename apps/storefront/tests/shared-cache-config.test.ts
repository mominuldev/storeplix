import { describe, expect, it } from 'vitest';
import { configuredBuildId, maxTtlSeconds, readSharedCacheSettings, sharedCacheUrl, validBuildId } from '@/lib/shared-cache/config';
import { SharedCacheHandler } from '@/lib/shared-cache/handler';
import { classifyError, createCacheLogger, LOG_INTERVAL_MS } from '@/lib/shared-cache/log';
import { PHASE_PRODUCTION_BUILD, sharedCacheNextConfig } from '@/lib/shared-cache/next-config';
import nextConfig from '@/next.config';

/** PHASE-9C §4.1: env handling, the next.config fragment (unset URL = Next default, build never uses Redis), logging. */

describe('shared cache settings', () => {
  it('is off unless STOREFRONT_CACHE_REDIS_URL is a redis URL', () => {
    expect(sharedCacheUrl({})).toBeNull();
    expect(sharedCacheUrl({ STOREFRONT_CACHE_REDIS_URL: '   ' })).toBeNull();
    expect(sharedCacheUrl({ STOREFRONT_CACHE_REDIS_URL: 'http://x' })).toBeNull();
    expect(sharedCacheUrl({ STOREFRONT_CACHE_REDIS_URL: ' redis://:pw@redis-cache:6379/0 ' })).toBe('redis://:pw@redis-cache:6379/0');
    expect(sharedCacheUrl({ STOREFRONT_CACHE_REDIS_URL: 'rediss://h:6380' })).toBe('rediss://h:6380');
  });

  it('STOREFRONT_CACHE_MAX_TTL defaults to 86400 and is clamped to 60–604800', () => {
    expect(maxTtlSeconds({})).toBe(86_400);
    expect(maxTtlSeconds({ STOREFRONT_CACHE_MAX_TTL: 'abc' })).toBe(86_400);
    expect(maxTtlSeconds({ STOREFRONT_CACHE_MAX_TTL: '-5' })).toBe(86_400);
    expect(maxTtlSeconds({ STOREFRONT_CACHE_MAX_TTL: '10' })).toBe(60);
    expect(maxTtlSeconds({ STOREFRONT_CACHE_MAX_TTL: '3600' })).toBe(3_600);
    expect(maxTtlSeconds({ STOREFRONT_CACHE_MAX_TTL: '9999999' })).toBe(604_800);
    expect(readSharedCacheSettings({ STOREFRONT_CACHE_REDIS_URL: 'redis://h' })).toEqual({ url: 'redis://h', maxTtlSeconds: 86_400 });
  });

  it('accepts only key-safe build ids', () => {
    expect(validBuildId('a1_B-2')).toBe('a1_B-2');
    expect(validBuildId('a:b')).toBeNull();
    expect(validBuildId('a*')).toBeNull();
    expect(validBuildId('')).toBeNull();
    expect(configuredBuildId({ STOREFRONT_BUILD_ID: ' 4fd3c2f ' })).toBe('4fd3c2f');
  });
});

describe('next.config shared cache fragment', () => {
  const env = { STOREFRONT_CACHE_REDIS_URL: 'redis://h:6380' };

  it('unset URL = Next default: no cacheHandler, default memory cache', () => {
    expect(sharedCacheNextConfig('phase-production-server', '/app', {})).toEqual({});
  });

  it('URL set at runtime: handler path + cacheMaxMemorySize 0', () => {
    expect(sharedCacheNextConfig('phase-production-server', '/app', env)).toEqual({
      cacheHandler: '/app/lib/shared-cache/handler.ts',
      cacheMaxMemorySize: 0,
    });
  });

  it('never during next build (a build must not need Redis)', () => {
    expect(sharedCacheNextConfig(PHASE_PRODUCTION_BUILD, '/app', env)).toEqual({});
  });

  it('STOREFRONT_BUILD_ID pins the build id', async () => {
    const out = sharedCacheNextConfig(PHASE_PRODUCTION_BUILD, '/app', { STOREFRONT_BUILD_ID: 'abc123' });
    expect(await out.generateBuildId?.()).toBe('abc123');
  });

  it('is wired into next.config.ts', () => {
    const original = process.env.STOREFRONT_CACHE_REDIS_URL;
    try {
      delete process.env.STOREFRONT_CACHE_REDIS_URL;
      expect(nextConfig('phase-production-server').cacheHandler).toBeUndefined();
      process.env.STOREFRONT_CACHE_REDIS_URL = 'redis://h:6380';
      const on = nextConfig('phase-production-server');
      expect(on.cacheHandler).toMatch(/lib\/shared-cache\/handler\.ts$/);
      expect(on.cacheMaxMemorySize).toBe(0);
      expect(nextConfig(PHASE_PRODUCTION_BUILD).cacheHandler).toBeUndefined();
    } finally {
      if (original === undefined) delete process.env.STOREFRONT_CACHE_REDIS_URL;
      else process.env.STOREFRONT_CACHE_REDIS_URL = original;
    }
  });

  it('a handler constructed during the build phase never touches Redis', async () => {
    const before = { phase: process.env.NEXT_PHASE, url: process.env.STOREFRONT_CACHE_REDIS_URL };
    try {
      process.env.NEXT_PHASE = PHASE_PRODUCTION_BUILD;
      process.env.STOREFRONT_CACHE_REDIS_URL = 'redis://127.0.0.1:1';
      const h = new SharedCacheHandler({ serverDistDir: '/nonexistent/server' });
      expect(await h.get('k', { kind: 'FETCH', tags: [] })).toBeNull();
      await expect(h.revalidateTag('t')).resolves.toBeUndefined();
    } finally {
      for (const [k, v] of [['NEXT_PHASE', before.phase], ['STOREFRONT_CACHE_REDIS_URL', before.url]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('shared cache logging (S387)', () => {
  it('logs fixed codes only, at most once a minute per event, with a suppressed count', () => {
    const lines: string[] = [];
    let t = 1_000_000;
    const log = createCacheLogger((l) => lines.push(l), () => t);
    log.problem('get', 'unavailable');
    log.problem('get', 'unavailable');
    log.problem('set', 'unavailable');
    t += LOG_INTERVAL_MS;
    log.problem('get', 'unavailable');
    expect(lines).toHaveLength(3);
    const third = JSON.parse(lines[2]!);
    expect(third).toMatchObject({ level: 'error', event: 'shared_cache_problem', op: 'get', reason: 'unavailable', suppressed: 1 });
    expect(Object.keys(third).sort()).toEqual(['event', 'level', 'msg', 'op', 'reason', 'suppressed', 'time']);
  });

  it('classifies driver errors by class name only, so their messages (URL, password, key, tag) never reach a log', () => {
    const secretish = 'redis://:hunter2@redis-cache:6380 spsf:abc:t:store:shop.example.com';
    const lines: string[] = [];
    const log = createCacheLogger((l) => lines.push(l));
    for (const [name, code] of [['ConnectionTimeoutError', undefined], ['SocketClosedUnexpectedlyError', undefined], ['Error', 'ECONNREFUSED'], ['ReplyError', undefined]] as const) {
      const err = Object.assign(new Error(secretish), code ? { code } : {});
      err.name = name;
      log.problem('get', classifyError(err));
    }
    expect(classifyError(Object.assign(new Error(secretish), { name: 'ReplyError' }))).toBe('error');
    expect(lines.join('\n')).not.toMatch(/hunter2|redis:\/\/|redis-cache|spsf:|shop\.example\.com/);
  });
});
