/**
 * PHASE-9C §4.1: hand-off between the cache handler and `/api/revalidate`.
 *
 * Next loads the cacheHandler with a native `import()` (next/dist/server/lib/incremental-cache, via
 * next/dist/lib/format-dynamic-import-path.js), while the route is bundled: two module instances. They meet on
 * `globalThis`. Next constructs the handler for every request before user code runs (next/dist/build/templates/
 * app-route.js → routeModule.getIncrementalCache), so the invalidator exists when the route needs it.
 *
 * Why the route can't simply call `revalidateTag`: in a route handler Next only queues the tag and runs the handler's
 * `revalidateTag` from `pendingWaitUntil` after the response is built (next/dist/server/route-modules/app-route/
 * module.js resolvePendingRevalidations → next/dist/server/revalidation-utils.js), so a failure can never change the
 * status the caller sees. The route awaits the invalidation itself instead.
 */

export interface InvalidationDurations {
  expire?: number;
}

export interface SharedCacheInvalidator {
  /** Resolves only when every marker write was acknowledged by Redis. */
  invalidateTags(tags: readonly string[], durations?: InvalidationDurations): Promise<void>;
}

const KEY = Symbol.for('storeplix.storefront.sharedCacheInvalidator');
type Holder = { [KEY]?: SharedCacheInvalidator };

export function registerSharedCacheInvalidator(invalidator: SharedCacheInvalidator): void {
  (globalThis as Holder)[KEY] = invalidator;
}

export function sharedCacheInvalidator(): SharedCacheInvalidator | undefined {
  return (globalThis as Holder)[KEY];
}

/** Test seam. */
export function clearSharedCacheInvalidator(): void {
  delete (globalThis as Holder)[KEY];
}
