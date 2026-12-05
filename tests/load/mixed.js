/**
 * PHASE-9C §5.2 acceptance run (roadmap 9.3, AC 4): storefront.js and checkout.js at once. The checkouts start when the
 * page-view ramp ends, so both run at full rate for the same 10 minutes. AC 4 closes only on production-like staging
 * (P9C-11); a local run is a baseline.
 */
import { browse } from './lib/browse.js';
import { checkout } from './lib/checkout.js';
import { RAMP_MINUTES, STEADY_MINUTES } from './lib/config.js';
import { loadSetup, loadTeardown } from './lib/run.js';
import { baseOptions, browseScenarios, checkoutScenario, checkoutsPerMinute, minimumOrders } from './lib/scenarios.js';
import { makeSummary } from './lib/summary.js';

export const options = baseOptions(
  Object.assign({}, browseScenarios(), checkoutScenario(checkoutsPerMinute(), `${STEADY_MINUTES}m`, `${RAMP_MINUTES}m`)),
  minimumOrders(checkoutsPerMinute(), STEADY_MINUTES),
);

export const setup = loadSetup;
export const teardown = loadTeardown;
export const handleSummary = makeSummary('mixed');

export function browsePage(data) {
  browse(data.shops);
}

export function checkoutFlow(data) {
  checkout(data);
}
