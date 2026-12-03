import { config } from './config.js';

/**
 * End-of-test summary (PHASE-9C §5.2): one JSON file in the git-ignored `tests/load/results/` (paths are relative to the
 * k6 working directory, which must be `tests/load`) and a short text block on stdout.
 *
 * k6 puts `setup_data` into the summary data. It is dropped here: it holds shop data and the before-scrape, and must
 * never grow a token. The file keeps metric values, thresholds and check counts only. No URLs (the `url` system tag is
 * off), no headers, no bodies, no phone numbers, no cookies.
 */
const metric = (data, name) => (data.metrics[name] ? data.metrics[name].values : null);
const val = (data, name, key) => {
  const v = metric(data, name);
  return v && v[key] !== undefined ? v[key] : null;
};

function crossed(data) {
  const out = [];
  for (const name of Object.keys(data.metrics)) {
    const t = data.metrics[name].thresholds || {};
    for (const expr of Object.keys(t)) if (!t[expr].ok) out.push(`${name} ${expr}`);
  }
  return out;
}

export function makeSummary(script) {
  return function handleSummary(data) {
    const setup = data.setup_data || {};
    const runId = typeof setup.runId === 'string' && /^[a-z0-9]{6,40}$/.test(setup.runId) ? setup.runId : 'norun';
    const clean = Object.assign({}, data);
    delete clean.setup_data;
    const report = {
      script,
      run_id: runId,
      environment: config.environment,
      scale: config.scale,
      storefronts: config.storefronts.length,
      // The AC figure: API-side, from the API's own histogram (api-latency.js). Never the storefront figure.
      api_server: {
        p95_within_500ms: val(data, 'api_server_p95_within_500ms', 'value'),
        p95_estimate_ms: val(data, 'api_server_p95_estimate_ms', 'value'),
        requests: val(data, 'api_server_requests', 'value'),
        non_2xx: val(data, 'api_server_non_2xx', 'value'),
      },
      // Reported separately: k6-side timings.
      storefront_ms: metric(data, 'storefront_duration'),
      api_client_ms: metric(data, 'api_client_duration'),
      orders_created: val(data, 'orders_created', 'count'),
      units_sold: val(data, 'units_sold', 'count'),
      checkout_errors: val(data, 'checkout_errors', 'count'),
      checkout_replays: val(data, 'checkout_replays', 'count'),
      rate_limited_429: val(data, 'rate_limited_429', 'count'),
      http_req_failed_rate: val(data, 'http_req_failed', 'rate'),
      checks_rate: val(data, 'checks', 'rate'),
      dropped_iterations: val(data, 'dropped_iterations', 'count'),
      thresholds_crossed: crossed(data),
      k6: clean,
    };
    const fmt = (v) => (v === null || v === undefined ? 'n/a' : typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v));
    const sf = report.storefront_ms || {};
    const text = [
      '',
      `== ${script} run ${runId} (${report.environment}, scale ${report.scale}) ==`,
      `API p95 <= 500 ms (API histogram): ${report.api_server.p95_within_500ms === 1 ? 'yes' : 'NO / not measured'}; ` +
        `estimate ${fmt(report.api_server.p95_estimate_ms)} ms over ${fmt(report.api_server.requests)} requests; non-2xx ${fmt(report.api_server.non_2xx)}`,
      `storefront (k6 side, not the AC figure): p95 ${fmt(sf['p(95)'])} ms, p99 ${fmt(sf['p(99)'])} ms`,
      `orders created ${fmt(report.orders_created)}, units ${fmt(report.units_sold)}, checkout errors ${fmt(report.checkout_errors)}, replays ${fmt(report.checkout_replays)}`,
      `http_req_failed ${fmt(report.http_req_failed_rate)}, checks ${fmt(report.checks_rate)}, dropped ${fmt(report.dropped_iterations)}, 429s ${fmt(report.rate_limited_429)}`,
      report.thresholds_crossed.length === 0 ? 'thresholds: all passed' : `thresholds crossed: ${report.thresholds_crossed.join('; ')}`,
      `correctness check: RUN_ID=${runId} EXPECTED_ORDERS=${fmt(report.orders_created)} EXPECTED_UNITS=${fmt(report.units_sold)} (see README)`,
      '',
    ].join('\n');
    return { [`results/${script}-${runId}.json`]: JSON.stringify(report, null, 2), stdout: text };
  };
}
