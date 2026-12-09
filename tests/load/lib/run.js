import { checkConfig, config, newRunId } from './config.js';
import { discoverShops } from './shops.js';
import { reportApiLatency, scrapeBefore } from './api-latency.js';

/**
 * Shared `setup()` / `teardown()`. The guard runs first: nothing is sent until every target, the key, the token and
 * the environment have passed `checkConfig()` (S386).
 */
export function loadSetup() {
  checkConfig();
  const shops = discoverShops();
  const runId = newRunId();
  const phoneSeed = Math.floor(Math.random() * 1e8);
  // Last, so shop discovery is not part of the measured API p95.
  const before = scrapeBefore();
  console.log(`run ${runId}: ${shops.length} shops, ${config.storefronts.length} storefront(s), scale ${config.scale}`);
  return { shops, runId, phoneSeed, before };
}

export function loadTeardown(data) {
  if (!data || !data.before) return;
  reportApiLatency(data.before);
}
