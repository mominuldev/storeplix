/**
 * PHASE-9C §5.2 storefront load: 200 rps of page views for 10 minutes after a 2-minute ramp, over the 20 seeded shops
 * (home 40 %, collection 25 %, product 30 %, search 5 %), through both production-mode storefronts. README.md.
 */
import { browse } from './lib/browse.js';
import { loadSetup, loadTeardown } from './lib/run.js';
import { baseOptions, browseScenarios } from './lib/scenarios.js';
import { makeSummary } from './lib/summary.js';

export const options = baseOptions(browseScenarios());

export const setup = loadSetup;
export const teardown = loadTeardown;
export const handleSummary = makeSummary('storefront');

export function browsePage(data) {
  browse(data.shops);
}
