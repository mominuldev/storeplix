/**
 * PHASE-9C §5.2 smoke: under 30 seconds at a low rate, same flows, guard and thresholds as mixed.js. It proves the
 * scripts and the stack fit together; it proves nothing about capacity. CI runs `k6 inspect` on it, never a run.
 */
import { browse } from './lib/browse.js';
import { checkout } from './lib/checkout.js';
import { loadSetup, loadTeardown } from './lib/run.js';
import { baseOptions, checkoutScenario, minimumOrders } from './lib/scenarios.js';
import { makeSummary } from './lib/summary.js';

const RPS = 4;
const CHECKOUTS_PER_MINUTE = 4;
const SECONDS = 20;

export const options = baseOptions(
  Object.assign(
    {
      browse: {
        executor: 'constant-arrival-rate', exec: 'browsePage', rate: RPS, timeUnit: '1s', duration: `${SECONDS}s`,
        preAllocatedVUs: 10, maxVUs: 20,
      },
    },
    checkoutScenario(CHECKOUTS_PER_MINUTE, `${SECONDS}s`),
  ),
  // 4/min for 20 s starts 2 checkouts (0 s and 15 s); both must create an order.
  minimumOrders(CHECKOUTS_PER_MINUTE, SECONDS / 60),
);

export const setup = loadSetup;
export const teardown = loadTeardown;
export const handleSummary = makeSummary('smoke');

export function browsePage(data) {
  browse(data.shops);
}

export function checkoutFlow(data) {
  checkout(data);
}
