import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import { config } from './config.js';
import { TargetRefused, assertAllowedRedirect, assertAllowedTarget, assertShopHost } from './target-guard.js';

/**
 * The only place that sends requests. It checks every origin against the guard, never follows a redirect and counts
 * anything outside 2xx as a failure, 3xx and 429 included (PHASE-9C §5.2: a 429 is an error, not an ignored status).
 * Storefront and API timings are kept in separate metrics, and neither is the AC's API p95 (see api-latency.js).
 *
 * Never run these scripts with `--http-debug`: it prints request headers, i.e. the storefront key and metrics token.
 */
export const storefrontDuration = new Trend('storefront_duration', true);
/** API time as k6 sees it (checkout's direct calls): includes Nginx and php-fpm queueing, which the API can't see. */
export const apiClientDuration = new Trend('api_client_duration', true);
export const rateLimited = new Counter('rate_limited_429');

http.setResponseCallback(http.expectedStatuses({ min: 200, max: 299 }));

const checked = {};

function send(method, base, path, body, headers, name, kind) {
  if (checked[base] === undefined) {
    const { rest } = assertAllowedTarget(base, config.allowedHost);
    if (rest !== '') throw new TargetRefused('a base URL must be an origin only');
    checked[base] = true;
  }
  // The base is a checked origin and the path starts with "/", so the checked host is the host that gets the request.
  if (typeof path !== 'string' || !path.startsWith('/')) throw new TargetRefused('a request path must start with "/"');
  const url = `${base}${path}`;

  const res = http.request(method, url, body, {
    headers,
    redirects: 0,
    timeout: '10s',
    tags: { name, kind },
  });
  if (kind === 'storefront') storefrontDuration.add(res.timings.duration, { name });
  if (kind === 'api') apiClientDuration.add(res.timings.duration, { name });
  if (res.status === 429) rateLimited.add(1, { name, kind });
  if (res.status >= 300 && res.status < 400) {
    try {
      assertAllowedRedirect(url, res.headers.Location || '', config.allowedHost);
    } catch (e) {
      if (!(e instanceof TargetRefused)) throw e;
      exec.test.abort(`${name} answered ${res.status} with a redirect off the load stack. ${e.message}`);
    }
  }
  return res;
}

/** A page or route handler on a storefront, as a browser on `shopHost` behind our trusted proxy would send it. */
export function storefront(base, shopHost, path, { ip, cookie = '', name }) {
  const headers = { Host: assertShopHost(shopHost), 'X-Forwarded-For': ip, Accept: 'text/html,application/json' };
  if (cookie !== '') headers.Cookie = cookie;
  return send('GET', base, path, null, headers, name, 'storefront');
}

/** A call the storefront server makes to the API: the same headers as `buildCommerceRequest()` (lib/commerce-request.ts). */
export function api(method, shopHost, path, { ip = '', cart = '', idempotencyKey = '', body, name }) {
  const headers = {
    Accept: 'application/json',
    'X-Storefront-Host': assertShopHost(shopHost),
    'X-Storefront-Key': __ENV.STOREFRONT_API_KEY,
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (ip !== '') headers['X-Storefront-Client-Ip'] = ip;
  if (cart !== '') headers['X-Cart-Token'] = cart;
  if (idempotencyKey !== '') headers['Idempotency-Key'] = idempotencyKey;
  return send(method, config.api, `/api/v1${path}`, body === undefined ? null : JSON.stringify(body), headers, name, 'api');
}

/** `GET /api/v1/internal/metrics` on the internal listener (PHASE-9A §4.3). The body is never logged or saved. */
export function scrape() {
  return send('GET', config.metrics, '/api/v1/internal/metrics', null, { Authorization: `Bearer ${__ENV.METRICS_TOKEN}` }, 'metrics_scrape', 'scrape');
}

/** Parsed JSON, or null. Never throws and never logs the body, because it can hold tokens and phone numbers. */
export function json(res) {
  try {
    return res.json();
  } catch (_) {
    return null;
  }
}

/** Safe property walk: `dig(body, 'data', 'order', 'number')` → value or undefined, never a TypeError inside a check. */
export function dig(value, ...keys) {
  let v = value;
  for (const k of keys) {
    if (v === null || v === undefined || typeof v !== 'object') return undefined;
    v = v[k];
  }
  return v;
}

/** The API's stable error code, safe to log. */
export function errorCode(res) {
  const code = dig(json(res), 'error', 'code');
  return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'none';
}
