import path from 'node:path';
import { configuredBuildId, sharedCacheUrl } from './config.ts';

/** Next's phase name for `next build` (next/constants PHASE_PRODUCTION_BUILD). */
export const PHASE_PRODUCTION_BUILD = 'phase-production-build';

export interface SharedCacheNextConfig {
  cacheHandler?: string;
  cacheMaxMemorySize?: number;
  generateBuildId?: () => Promise<string | null>;
}

/**
 * PHASE-9C §4.1 next.config.ts fragment.
 * - STOREFRONT_CACHE_REDIS_URL empty → nothing changes (Next's default file-system + memory cache).
 * - Set → `cacheHandler` = lib/shared-cache/handler.ts (loaded natively by Node) and `cacheMaxMemorySize: 0`, so no
 *   replica keeps a private copy another replica can't invalidate. Never during `next build`: the build stays
 *   Redis-free, and `next start` re-reads this config at runtime (next/dist/server/next.js loadConfig with
 *   PHASE_PRODUCTION_SERVER), so the runtime env decides.
 * - STOREFRONT_BUILD_ID (optional, e.g. the git sha) pins Next's build id for separately built images of one release.
 */
export function sharedCacheNextConfig(phase: string, projectDir: string, env: Readonly<Record<string, string | undefined>> = process.env): SharedCacheNextConfig {
  const out: SharedCacheNextConfig = {};
  const buildId = configuredBuildId(env);
  if (buildId) out.generateBuildId = async () => buildId;
  if (phase !== PHASE_PRODUCTION_BUILD && sharedCacheUrl(env)) {
    out.cacheHandler = path.join(projectDir, 'lib', 'shared-cache', 'handler.ts');
    out.cacheMaxMemorySize = 0;
  }
  return out;
}
