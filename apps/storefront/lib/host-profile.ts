import { z } from './zod';
import { isSuspendedConfigBody } from './suspended-config';
import { validPixelId, type BrowserPixel } from './tracking-ids';

/**
 * The proxy's one cached lookup per host (PHASE-8-1 P8-12 suspension + PHASE-9D §2.1 CSP tracking hosts). Same request
 * as the server components' `GET /storefront/config` (public, no preview token). Edge/proxy safe, pure apart from the
 * injected fetch.
 *
 * Answers are kept per process for HOST_PROFILE_TTL_MS (15 s) so the lookup costs at most one API call per host per
 * window. Failures are never cached and never block a page: `getHostProfile` returns null and the caller decides
 * (suspension: render normally; CSP: allow the union of all tracking providers for that response).
 */
export const HOST_PROFILE_TTL_MS = 15_000;
const MAX_ENTRIES = 2000;
const TIMEOUT_MS = 3000;

export const BROWSER_PIXELS: readonly BrowserPixel[] = ['meta_pixel', 'ga4', 'tiktok_pixel'];

export interface HostProfile {
  suspended: boolean;
  /** Browser pixels this (active) store loads; empty for draft, suspended and unknown hosts. */
  pixels: BrowserPixel[];
}

type Entry = HostProfile & { at: number };
const answers = new Map<string, Entry>();
const inflight = new Map<string, Promise<HostProfile | null>>();

export interface HostProfileOptions {
  fetch?: typeof fetch;
  now?: () => number;
  apiUrl?: string;
  apiKey?: string;
}

// Only the fields we need; everything else in the config is ignored (Zod at the trust boundary).
const ProfileSchema = z.object({
  data: z.object({
    store: z.object({ status: z.string() }).optional(),
    tracking: z
      .object({ meta_pixel_id: z.unknown().optional(), ga4_measurement_id: z.unknown().optional(), tiktok_pixel_id: z.unknown().optional() })
      .nullable()
      .optional(),
  }),
});

/** Pixels from a `/storefront/config` body: only for an active store and only IDs matching the shared patterns. */
export function pixelsFromConfigBody(body: unknown): BrowserPixel[] {
  const parsed = ProfileSchema.safeParse(body);
  if (!parsed.success) return [];
  const { store, tracking } = parsed.data.data;
  if (store?.status !== 'active' || !tracking) return [];
  const out: BrowserPixel[] = [];
  if (validPixelId('meta_pixel', tracking.meta_pixel_id)) out.push('meta_pixel');
  if (validPixelId('ga4', tracking.ga4_measurement_id)) out.push('ga4');
  if (validPixelId('tiktok_pixel', tracking.tiktok_pixel_id)) out.push('tiktok_pixel');
  return out;
}

/** The cached profile, or null when it couldn't be learned (no key, network error, 5xx, timeout). */
export async function getHostProfile(host: string, opts: HostProfileOptions = {}): Promise<HostProfile | null> {
  const apiKey = opts.apiKey ?? (process.env.STOREFRONT_API_KEY || undefined);
  if (!apiKey) return null;
  const now = opts.now ?? Date.now;
  const hit = answers.get(host);
  if (hit && now() - hit.at < HOST_PROFILE_TTL_MS) return { suspended: hit.suspended, pixels: hit.pixels };

  const pending = inflight.get(host);
  if (pending) return pending;
  const apiUrl = (opts.apiUrl ?? process.env.STOREFRONT_API_URL ?? 'http://localhost:8010').replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;

  const lookup = (async (): Promise<HostProfile | null> => {
    try {
      const res = await doFetch(`${apiUrl}/api/v1/storefront/config`, {
        headers: { Accept: 'application/json', 'X-Storefront-Host': host, 'X-Storefront-Key': apiKey },
        cache: 'no-store',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // 404 (unknown host) is a definite answer: nothing to track, not suspended. Other errors: unknown.
      if (res.status === 404) return remember(host, { suspended: false, pixels: [] }, now());
      if (!res.ok) return null;
      const body: unknown = await res.json().catch(() => null);
      return remember(host, { suspended: isSuspendedConfigBody(body), pixels: pixelsFromConfigBody(body) }, now());
    } catch {
      return null;
    } finally {
      inflight.delete(host);
    }
  })();
  inflight.set(host, lookup);
  return lookup;
}

function remember(host: string, profile: HostProfile, at: number): HostProfile {
  answers.delete(host);
  answers.set(host, { ...profile, at });
  if (answers.size > MAX_ENTRIES) answers.delete(answers.keys().next().value!);
  return profile;
}

/** Tests only. */
export function clearHostProfileCache() {
  answers.clear();
  inflight.clear();
}
