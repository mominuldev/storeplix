import { sleep } from 'k6';
import exec from 'k6/execution';
import { Gauge } from 'k6/metrics';
import { scrape } from './http.js';
import { countClass, diffMetrics, mergeRoutes, parseMetrics, quantileWithin } from './prom.js';

/**
 * The AC's "API p95 < 500 ms" (roadmap 9.3) from the API's own 9a histogram, as `after - before` of two scrapes of
 * `/api/v1/internal/metrics`: one at the end of `setup()` and one in `teardown()`. Only shopper routes count
 * (`storefront.*`, `geo.bd`); see prom.js for why 500 ms is provable and what the histogram can't see.
 *
 * The verdict goes into gauges (thresholds in scenarios.js) and, when it fails or can't be measured, into
 * `exec.test.fail()`, so the run's exit code is non-zero. "Not measurable" is a failure, never a pass.
 */
export const apiP95Within500 = new Gauge('api_server_p95_within_500ms');
export const apiP95EstimateMs = new Gauge('api_server_p95_estimate_ms');
export const apiRequests = new Gauge('api_server_requests');
export const apiNon2xx = new Gauge('api_server_non_2xx');

function read() {
  const res = scrape();
  if (res.status !== 200 || typeof res.body !== 'string') throw new Error(`metrics scrape answered ${res.status}`);
  return parseMetrics(res.body);
}

/** In `setup()`, after shop discovery. Returns plain data for setup data (no token, no body). */
export function scrapeBefore() {
  return read();
}

/** In `teardown()`. Waits for the last requests' `terminate()` to record, then compares. */
export function reportApiLatency(before) {
  sleep(3);
  let diff;
  try {
    diff = diffMetrics(before, read());
  } catch (e) {
    apiP95Within500.add(0);
    exec.test.fail(`API p95 not measurable: ${e.message}`);
    return null;
  }
  const merged = mergeRoutes(diff);
  const p = quantileWithin(merged, '0.5', 0.95);
  const non2xx = countClass(diff, '1xx') + countClass(diff, '3xx') + countClass(diff, '4xx') + countClass(diff, '5xx');
  apiRequests.add(p.total);
  apiNon2xx.add(non2xx);
  if (p.estimateMs !== null) apiP95EstimateMs.add(p.estimateMs);
  apiP95Within500.add(p.met === true ? 1 : 0);
  if (p.met !== true) {
    exec.test.fail(p.met === null ? 'API p95 not measurable: no shopper requests recorded' : 'API p95 is above 500 ms (API histogram)');
  }
  if (non2xx > 0) exec.test.fail(`the API answered ${non2xx} shopper request(s) outside 2xx (API counters)`);
  return { requests: p.total, within_500ms: p.within, ratio_within_500ms: p.ratio, p95_estimate_ms: p.estimateMs, non_2xx: non2xx };
}
