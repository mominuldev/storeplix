import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const revalidateTag = vi.fn();
vi.mock('next/cache', () => ({ revalidateTag: (...args: unknown[]) => revalidateTag(...args) }));
const { POST } = await import('@/app/api/revalidate/route');
const { clearSharedCacheInvalidator, registerSharedCacheInvalidator } = await import('@/lib/shared-cache/registry');

const call = (body: unknown, auth = 'Bearer s3cret') =>
  POST(
    new Request('http://x/api/revalidate', {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

describe('POST /api/revalidate', () => {
  beforeEach(() => {
    vi.stubEnv('REVALIDATE_SECRET', 's3cret');
    // Shared cache off = Next's default cache (unset URL keeps today's behaviour).
    vi.stubEnv('STOREFRONT_CACHE_REDIS_URL', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    revalidateTag.mockReset();
  });

  it('revalidates valid hosts, skips invalid ones, and returns 200', async () => {
    const res = await call({ hosts: ['demo.storeplix.com', 'bad host', 'Shop.Example.com'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { revalidated: ['demo.storeplix.com', 'shop.example.com'], skipped: ['bad host'] },
    });
    expect(revalidateTag.mock.calls).toEqual([
      ['store:demo.storeplix.com', { expire: 0 }],
      ['store:shop.example.com', { expire: 0 }],
    ]);
  });

  it('returns 422 only when no host is valid', async () => {
    const res = await call({ hosts: ['bad host', 'also bad/'] });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('validation_failed');
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it('keeps 401 for a wrong secret and 503 when unconfigured', async () => {
    expect((await call({ host: 'demo.localhost' }, 'Bearer nope')).status).toBe(401);
    vi.stubEnv('REVALIDATE_SECRET', '');
    expect((await call({ host: 'demo.localhost' })).status).toBe(503);
    expect(revalidateTag).not.toHaveBeenCalled();
  });
});

describe('POST /api/revalidate with the shared Redis cache (PHASE-9C §4.1)', () => {
  const invalidateTags = vi.fn();
  beforeEach(() => {
    vi.stubEnv('REVALIDATE_SECRET', 's3cret');
    vi.stubEnv('STOREFRONT_CACHE_REDIS_URL', 'redis://:pw@redis-cache:6379');
    registerSharedCacheInvalidator({ invalidateTags });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    clearSharedCacheInvalidator();
    invalidateTags.mockReset();
    revalidateTag.mockReset();
  });

  it('expires every host tag in Redis before answering 200', async () => {
    invalidateTags.mockResolvedValue(undefined);
    const res = await call({ hosts: ['demo.storeplix.com', 'shop.example.com'] });
    expect(res.status).toBe(200);
    expect(invalidateTags).toHaveBeenCalledWith(['store:demo.storeplix.com', 'store:shop.example.com'], { expire: 0 });
    expect(revalidateTag).not.toHaveBeenCalled();
  });

  it('returns 503 revalidate_failed (which Laravel retries) when Redis did not confirm', async () => {
    invalidateTags.mockRejectedValue(new Error('shared cache invalidation failed'));
    const res = await call({ host: 'demo.localhost' });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('revalidate_failed');
    expect(JSON.stringify(body)).not.toMatch(/redis|pw|store:/);
  });

  it('returns 503 when the URL is set but the handler never started (never a silent success)', async () => {
    clearSharedCacheInvalidator();
    const res = await call({ host: 'demo.localhost' });
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('revalidate_failed');
  });

  it('still checks the secret and the body first', async () => {
    expect((await call({ host: 'demo.localhost' }, 'Bearer nope')).status).toBe(401);
    expect((await call({ hosts: ['bad host'] })).status).toBe(422);
    expect(invalidateTags).not.toHaveBeenCalled();
  });
});
