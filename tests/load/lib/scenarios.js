import { CHECKOUTS_PER_MINUTE, CHECKOUT_TARGET_SHARE, RAMP_MINUTES, SHOPS, STEADY_MINUTES, STOREFRONT_RPS, config } from './config.js';
import { PINNED_HOSTS } from './target-guard.js';

/**
 * k6 options for every script (PHASE-9C §5.2). Open model only: arrival-rate executors start iterations on a clock,
 * whether or not the system keeps up, and any iteration k6 couldn't start shows up in `dropped_iterations`.
 */
const scaled = (n) => Math.max(1, Math.round(n * config.scale));

export function storefrontRate() {
  const rps = scaled(STOREFRONT_RPS);
  // One host never gets more than 1/20 of the rate (browse.js goes round-robin): 10 rps of its 3,000/min limit.
  if (rps / SHOPS > 50) throw new Error('storefront rate would exceed 50 rps per shop host');
  return rps;
}

export const checkoutsPerMinute = () => scaled(CHECKOUTS_PER_MINUTE);

/** 2-minute ramp, then a constant rate for 10 minutes. */
export function browseScenarios(rps = storefrontRate(), ramp = `${RAMP_MINUTES}m`, steady = `${STEADY_MINUTES}m`) {
  // Arrival-rate executors drop an iteration while they initialise a VU mid-run, so start with enough for a slow
  // second (2 s per page at the target rate); a local baseline at 20 rps dropped 8 of 13,000 with only `rps` VUs.
  const vus = Math.max(20, rps * 2);
  return {
    browse_ramp: {
      executor: 'ramping-arrival-rate', exec: 'browsePage', startRate: 1, timeUnit: '1s',
      stages: [{ target: rps, duration: ramp }], preAllocatedVUs: vus, maxVUs: vus * 4,
    },
    browse: {
      executor: 'constant-arrival-rate', exec: 'browsePage', rate: rps, timeUnit: '1s', duration: steady, startTime: ramp,
      preAllocatedVUs: vus, maxVUs: vus * 4,
    },
  };
}

export function checkoutScenario(perMinute = checkoutsPerMinute(), duration = `${STEADY_MINUTES}m`, startTime = '0s') {
  // A checkout is ~10 requests; 2 s each under load would keep ~perMinute/3 VUs busy. Leave room.
  const vus = Math.max(10, perMinute);
  return {
    checkout: {
      executor: 'constant-arrival-rate', exec: 'checkoutFlow', rate: perMinute, timeUnit: '1m', duration, startTime,
      preAllocatedVUs: vus, maxVUs: vus * 4,
    },
  };
}

/** Orders the checkout scenario must create: 99 % of the iterations it was asked to start. */
export function minimumOrders(perMinute, minutes) {
  return Math.ceil(perMinute * minutes * CHECKOUT_TARGET_SHARE);
}

/** Thresholds that fail the run. A 429 is an error; "not measured" fails too (gauges without a sample are crossed). */
export function thresholds({ minOrders = null } = {}) {
  const t = {
    http_req_failed: ['rate==0'],
    checks: ['rate==1'],
    dropped_iterations: ['count==0'],
    rate_limited_429: ['count==0'],
    api_server_p95_within_500ms: ['value==1'],
    api_server_non_2xx: ['value==0'],
  };
  if (minOrders !== null) {
    t.checkout_errors = ['count==0'];
    t.orders_created = [`count>=${minOrders}`];
  }
  return t;
}

export function baseOptions(scenarios, minOrders = null) {
  return {
    scenarios,
    thresholds: thresholds({ minOrders }),
    hosts: PINNED_HOSTS,
    // Never follow a redirect (http.js also sets it per request): a 3xx is a failure, and its target is checked.
    maxRedirects: 0,
    discardResponseBodies: false,
    setupTimeout: '120s',
    teardownTimeout: '60s',
    summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
    // Tags stay low-cardinality and carry no URL: `name` and `kind` only (http.js).
    systemTags: ['status', 'method', 'name', 'scenario', 'check', 'error_code', 'expected_response'],
  };
}
