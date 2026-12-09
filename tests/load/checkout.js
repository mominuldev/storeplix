/**
 * PHASE-9C §5.2 checkout load: 50 complete cash-on-delivery checkouts per minute for 10 minutes, each with a new cart
 * and its own Idempotency-Key, over the 20 seeded shops. Counts orders created, not 2xx responses. README.md says
 * which steps go through the storefront and which call the API directly.
 */
import { checkout } from './lib/checkout.js';
import { STEADY_MINUTES } from './lib/config.js';
import { loadSetup, loadTeardown } from './lib/run.js';
import { baseOptions, checkoutScenario, checkoutsPerMinute, minimumOrders } from './lib/scenarios.js';
import { makeSummary } from './lib/summary.js';

export const options = baseOptions(checkoutScenario(), minimumOrders(checkoutsPerMinute(), STEADY_MINUTES));

export const setup = loadSetup;
export const teardown = loadTeardown;
export const handleSummary = makeSummary('checkout');

export function checkoutFlow(data) {
  checkout(data);
}
