/**
 * API latency from the API's own 9a histograms (PHASE-9C §5.2). Pure, so `node --test` covers it.
 *
 * The API exposes `storeplix_http_request_duration_seconds_bucket{route,le}` (cumulative, MetricsRenderer) with bounds
 * 0.025 … 0.25, 0.5, 1 … 10 s (Histogram::HTTP_BUCKETS) and `storeplix_http_requests_total{route,method,status_class}`.
 * Counters only go up, so `after - before` is the run. Because 0.5 is a bucket bound, "at least 95 % of requests took
 * 500 ms or less" is an exact count, not an estimate. The millisecond figure IS an estimate (linear inside a bucket).
 * The bound is inclusive: exactly 500.0 ms counts as inside it, so "p95 < 500 ms" is really proven as "p95 <= 500 ms".
 *
 * What the histogram measures (RecordHttpMetrics): from the first global middleware to `terminate()`, per worker. It
 * does NOT include Nginx, the php-fpm listen queue or framework boot, so a saturated pool looks faster here than to a
 * client; the scripts also keep k6's own `api_client_duration` for the calls they make to the API directly.
 */

const BUCKET = 'storeplix_http_request_duration_seconds_bucket';
const REQUESTS = 'storeplix_http_requests_total';

/** Routes a shopper's traffic reaches. Health checks and the scrape are fast and would pull the p95 down. */
export const isShopperRoute = (route) => route.startsWith('storefront.') || route === 'geo.bd';

function parseLabels(text) {
  const labels = {};
  const pair = /([a-z_]+)="((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = pair.exec(text)) !== null) labels[m[1]] = m[2];
  return labels;
}

/** Prometheus text → `{ buckets: {route: {le: cumulative}}, requests: {"route|class": n} }` for shopper routes only. */
export function parseMetrics(text) {
  const buckets = {};
  const requests = {};
  for (const line of String(text).split('\n')) {
    const bucket = line.startsWith(`${BUCKET}{`);
    if (!bucket && !line.startsWith(`${REQUESTS}{`)) continue;
    const m = /^[a-z_]+\{(.*)\} ([0-9.eE+-]+)$/.exec(line);
    if (m === null) throw new Error('unexpected metrics line');
    const labels = parseLabels(m[1]);
    const value = Number(m[2]);
    if (!Number.isFinite(value)) throw new Error('unexpected metrics value');
    if (labels.route === undefined || !isShopperRoute(labels.route)) continue;
    if (bucket) {
      (buckets[labels.route] = buckets[labels.route] || {})[labels.le] = value;
    } else {
      const key = `${labels.route}|${labels.status_class}`;
      requests[key] = (requests[key] || 0) + value;
    }
  }
  return { buckets, requests };
}

const subtract = (after, before, what) => {
  const d = after - (before || 0);
  if (d < 0) throw new Error(`${what} went down between scrapes (the metrics store was reset): no result`);
  return d;
};

/** `after - before`. Throws when a counter went down or disappeared, because then the run can't be measured. */
export function diffMetrics(before, after) {
  const buckets = {};
  const requests = {};
  for (const route of Object.keys(before.buckets)) {
    if (after.buckets[route] === undefined) throw new Error('a route vanished between scrapes (the metrics store was reset): no result');
  }
  for (const key of Object.keys(before.requests)) {
    if (after.requests[key] === undefined) throw new Error('a counter vanished between scrapes (the metrics store was reset): no result');
  }
  for (const route of Object.keys(after.buckets)) {
    buckets[route] = {};
    for (const le of Object.keys(after.buckets[route])) {
      buckets[route][le] = subtract(after.buckets[route][le], (before.buckets[route] || {})[le], 'a histogram bucket');
    }
  }
  for (const key of Object.keys(after.requests)) {
    requests[key] = subtract(after.requests[key], before.requests[key], 'a request counter');
  }
  return { buckets, requests };
}

/** Sums the cumulative buckets of the routes `pick` accepts. */
export function mergeRoutes(diff, pick = () => true) {
  const out = {};
  for (const route of Object.keys(diff.buckets)) {
    if (!pick(route)) continue;
    for (const le of Object.keys(diff.buckets[route])) out[le] = (out[le] || 0) + diff.buckets[route][le];
  }
  return out;
}

/**
 * Is the q-quantile at or below `bound` (a bucket label, such as "0.5")? `met` is null ("not proven") without samples or
 * when `bound` isn't a bucket. `estimateMs` is null when the quantile is above the last finite bucket.
 */
export function quantileWithin(cumulative, bound = '0.5', q = 0.95) {
  const total = cumulative['+Inf'] || 0;
  if (total <= 0 || cumulative[bound] === undefined) return { met: null, total, within: null, ratio: null, estimateMs: null };
  const rank = Math.ceil(q * total);
  const within = cumulative[bound];
  const bounds = Object.keys(cumulative).filter((le) => le !== '+Inf').sort((a, b) => Number(a) - Number(b));
  let lower = 0;
  let below = 0;
  let estimateMs = null;
  for (const le of bounds) {
    const n = cumulative[le];
    if (n >= rank) {
      estimateMs = Math.round((lower + (Number(le) - lower) * ((rank - below) / (n - below))) * 1000);
      break;
    }
    lower = Number(le);
    below = n;
  }
  return { met: within >= rank, total, within, ratio: within / total, estimateMs };
}

/** Responses in one status class ("4xx", "5xx") across all shopper routes. */
export function countClass(diff, statusClass) {
  return Object.keys(diff.requests).reduce((sum, key) => (key.endsWith(`|${statusClass}`) ? sum + diff.requests[key] : sum), 0);
}

/** Requests counted for one route, all status classes. */
export function countRoute(diff, route) {
  return Object.keys(diff.requests).reduce((sum, key) => (key.startsWith(`${route}|`) ? sum + diff.requests[key] : sum), 0);
}
