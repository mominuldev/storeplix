// API p95 from the API's own histograms (PHASE-9C §5.2): parsing, before/after difference and the 500 ms verdict.
// The fixtures use the exact family names, labels and bounds of apps/api/app/Support/Observability/Metrics.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countClass, countRoute, diffMetrics, isShopperRoute, mergeRoutes, parseMetrics, quantileWithin } from '../lib/prom.js';

const BOUNDS = ['0.025', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5', '10', '+Inf'];

/** Renders like MetricsRenderer::histogram(): cumulative buckets from per-bucket counts. */
function histogram(route, perBucket) {
  let c = 0;
  return BOUNDS.map((le, i) => {
    c += perBucket[i] || 0;
    return `storeplix_http_request_duration_seconds_bucket{route="${route}",le="${le}"} ${c}`;
  }).concat([`storeplix_http_request_duration_seconds_sum{route="${route}"} 1.5`, `storeplix_http_request_duration_seconds_count{route="${route}"} ${c}`]);
}

const text = (...blocks) => ['# HELP storeplix_http_requests_total API requests.', '# TYPE storeplix_http_requests_total counter']
  .concat(...blocks).concat(['storeplix_queue_size{queue="default"} 3', '']).join('\n');

describe('parseMetrics', () => {
  it('keeps shopper routes only', () => {
    assert.ok(isShopperRoute('storefront.checkout'));
    assert.ok(isShopperRoute('geo.bd'));
    assert.ok(!isShopperRoute('health.ready'));
    assert.ok(!isShopperRoute('admin.audit-logs.index'));
    const m = parseMetrics(text(histogram('storefront.config', [5]), histogram('health.ready', [100]),
      ['storeplix_http_requests_total{route="storefront.config",method="GET",status_class="2xx"} 5',
        'storeplix_http_requests_total{route="health.ready",method="GET",status_class="2xx"} 100']));
    assert.deepEqual(Object.keys(m.buckets), ['storefront.config']);
    assert.equal(m.buckets['storefront.config']['+Inf'], 5);
    assert.equal(countRoute(m, 'storefront.config'), 5);
  });

  it('refuses a malformed sample line instead of guessing', () => {
    assert.throws(() => parseMetrics('storeplix_http_requests_total{route="storefront.config"} abc'));
  });
});

describe('diffMetrics', () => {
  const before = parseMetrics(text(histogram('storefront.config', [10, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    ['storeplix_http_requests_total{route="storefront.config",method="GET",status_class="2xx"} 10']));

  it('subtracts the earlier scrape', () => {
    const after = parseMetrics(text(histogram('storefront.config', [30, 0, 0, 0, 5, 0, 0, 0, 0, 0]),
      histogram('storefront.checkout', [0, 0, 0, 2]),
      ['storeplix_http_requests_total{route="storefront.config",method="GET",status_class="2xx"} 35',
        'storeplix_http_requests_total{route="storefront.checkout",method="POST",status_class="4xx"} 2']));
    const d = diffMetrics(before, after);
    assert.equal(d.buckets['storefront.config']['+Inf'], 25);
    assert.equal(d.buckets['storefront.config']['0.025'], 20);
    assert.equal(d.buckets['storefront.checkout']['+Inf'], 2);
    assert.equal(countClass(d, '2xx'), 25);
    assert.equal(countClass(d, '4xx'), 2);
  });

  it('refuses a reset store (a counter went down or vanished)', () => {
    assert.throws(() => diffMetrics(before, parseMetrics(text(histogram('storefront.config', [3])))), /reset/);
    assert.throws(() => diffMetrics(before, parseMetrics(text())), /reset/);
  });
});

describe('quantileWithin', () => {
  const merged = (perBucket) => mergeRoutes(parseMetrics(text(histogram('storefront.products', perBucket))));

  it('passes when at least 95 % of requests took 500 ms or less', () => {
    const r = quantileWithin(merged([50, 30, 10, 3, 2, 5]), '0.5', 0.95); // 95 of 100 within 0.5 s
    assert.equal(r.met, true);
    assert.equal(r.total, 100);
    assert.equal(r.within, 95);
    assert.equal(r.estimateMs, 500);
  });

  it('fails at 94 %', () => {
    const r = quantileWithin(merged([50, 30, 10, 2, 2, 6]), '0.5', 0.95);
    assert.equal(r.met, false);
    assert.ok(r.estimateMs > 500 && r.estimateMs <= 1000, String(r.estimateMs));
  });

  it('uses rank ceil(0.95 n): n = 21 needs 20 within, n = 41 needs 39', () => {
    assert.equal(quantileWithin(merged([20, 0, 0, 0, 0, 1]), '0.5', 0.95).met, true);
    assert.equal(quantileWithin(merged([19, 0, 0, 0, 0, 2]), '0.5', 0.95).met, false);
    assert.equal(quantileWithin(merged([38, 0, 0, 0, 0, 3]), '0.5', 0.95).met, false);
    assert.equal(quantileWithin(merged([39, 0, 0, 0, 0, 2]), '0.5', 0.95).met, true);
  });

  it('is "not proven" without samples or without a 0.5 bucket', () => {
    assert.equal(quantileWithin(merged([]), '0.5').met, null);
    assert.equal(quantileWithin({ '1': 5, '+Inf': 5 }, '0.5').met, null);
  });

  it('has no millisecond estimate above the last finite bucket', () => {
    const r = quantileWithin(merged([0, 0, 0, 0, 0, 0, 0, 0, 0, 10]), '0.5');
    assert.equal(r.met, false);
    assert.equal(r.estimateMs, null);
  });

  it('merges every shopper route into one distribution', () => {
    const m = parseMetrics(text(histogram('storefront.config', [95]), histogram('storefront.checkout', [0, 0, 0, 0, 0, 5])));
    const r = quantileWithin(mergeRoutes(m), '0.5');
    assert.equal(r.total, 100);
    assert.equal(r.met, true);
  });
});
