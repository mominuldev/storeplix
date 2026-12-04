import { HOST_PROFILE_TTL_MS, clearHostProfileCache, getHostProfile, type HostProfileOptions } from './host-profile';

/**
 * Phase 8.1 (P8-12): does this host belong to a suspended shop? Asked by the proxy, because only the proxy can answer
 * with HTTP 503 (a page render always commits to 200/404). Since Phase 9d the answer comes from the shared host profile
 * (`lib/host-profile.ts`), which also carries the store's tracking pixels for the CSP: still one cached
 * `GET /storefront/config` per host every SUSPENSION_TTL_MS. Failures are never cached and never block a page: on any
 * error the request renders normally (and the render path, which sees the same config, falls back to the unavailable
 * page itself).
 */
export const SUSPENSION_TTL_MS = HOST_PROFILE_TTL_MS;

export type SuspensionCheckOptions = HostProfileOptions;

/** Hosts the proxy never checks: Next internals, our static platform files and the storefront's own JSON/route API. */
export function needsSuspensionCheck(method: string, pathname: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  return !/^\/(?:api|platform|_next)(?:\/|$)/.test(pathname);
}

export async function isHostSuspended(host: string, opts: SuspensionCheckOptions = {}): Promise<boolean> {
  return (await getHostProfile(host, opts))?.suspended ?? false;
}

/** Tests only. */
export function clearSuspensionCache() {
  clearHostProfileCache();
}
