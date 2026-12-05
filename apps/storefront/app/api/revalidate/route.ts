import { revalidateTag } from 'next/cache';
import { serverEnv } from '@/lib/env';
import { storeTag } from '@/lib/cache-tags';
import { bearerToken, parseRevalidateBody, secretMatches } from '@/lib/revalidate';
import { sharedCacheUrl } from '@/lib/shared-cache/config';
import { sharedCacheInvalidator } from '@/lib/shared-cache/registry';

/**
 * POST /api/revalidate  (called by Laravel when a merchant publishes)
 *   Authorization: Bearer <REVALIDATE_SECRET>
 *   { "host": "demo.storeplix.com" }  or  { "hosts": ["a.storeplix.com", "shop.example.com"] }
 * Expires the `store:{host}` cache tag so the next request fetches fresh config. Invalid hosts in
 * a batch are skipped (200 with `skipped`); 422 only when no host is valid.
 *
 * PHASE-9C §4.1: with the shared Redis cache on (STOREFRONT_CACHE_REDIS_URL), the tags are expired in Redis for every
 * replica and build before answering, and a failure is a 503 `revalidate_failed` (Laravel retries it). Next's own
 * `revalidateTag` can't report that: in a route it runs after the response is built (lib/shared-cache/registry.ts).
 */
export async function POST(request: Request) {
  const secret = serverEnv.revalidateSecret;
  if (!secret) {
    return Response.json({ error: { code: 'revalidate_disabled', message: 'Revalidation is not configured' } }, { status: 503 });
  }
  if (!secretMatches(bearerToken(request.headers.get('authorization')), secret)) {
    return Response.json({ error: { code: 'unauthorized', message: 'Invalid revalidation secret' } }, { status: 401 });
  }

  const targets = parseRevalidateBody(await request.json().catch(() => null));
  if (!targets) {
    return Response.json(
      { error: { code: 'validation_failed', message: 'Body must be {"host": string} or {"hosts": string[]} with at least one valid hostname' } },
      { status: 422 },
    );
  }

  const tags = targets.hosts.map(storeTag);
  if (sharedCacheUrl()) {
    // No invalidator = the handler didn't start (e.g. unreadable build id): never report that as success.
    const shared = sharedCacheInvalidator();
    try {
      if (!shared) throw new Error('shared cache handler not active');
      await shared.invalidateTags(tags, { expire: 0 });
    } catch {
      return Response.json(
        { error: { code: 'revalidate_failed', message: 'The shared cache could not be revalidated; retry later' } },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  } else {
    // Publish must show immediately: expire now rather than serve stale-while-revalidate.
    for (const tag of tags) revalidateTag(tag, { expire: 0 });
  }
  return Response.json({ data: { revalidated: targets.hosts, skipped: targets.skipped } });
}
