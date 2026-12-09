import { TargetRefused, assertAllowedTarget, parseAllowedHost } from './target-guard.js';

/**
 * Run settings from the environment. Reading them never throws, so `k6 inspect` works without any of them;
 * `checkConfig()` runs first in `setup()` and aborts the run. Secrets (STOREFRONT_API_KEY, METRICS_TOKEN) stay in
 * `__ENV`: they are never put in setup data, metrics, tags, logs or the summary.
 */
export const SHOPS = 20;
export const STOREFRONT_RPS = 200;
export const CHECKOUTS_PER_MINUTE = 50;
export const RAMP_MINUTES = 2;
export const STEADY_MINUTES = 10;
/** PHASE-9C §5.2: completed checkouts must reach 99 % of the target. */
export const CHECKOUT_TARGET_SHARE = 0.99;

const list = (v) => String(v || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter((s) => s !== '');

/** A scale below 1 gives a baseline on a small machine. It can't go above 1, and it is written into the result. */
const rawScale = __ENV.LOAD_SCALE === undefined || __ENV.LOAD_SCALE === '' ? 1 : Number(__ENV.LOAD_SCALE);
const rawEnv = String(__ENV.LOAD_ENVIRONMENT || 'local');

export const config = {
  storefronts: list(__ENV.LOAD_STOREFRONT_URLS),
  api: list(__ENV.LOAD_API_URL)[0] || '',
  metrics: list(__ENV.LOAD_METRICS_URL)[0] || '',
  allowedHost: __ENV.LOAD_ALLOWED_HOST || '',
  environment: /^[a-z]{1,16}$/.test(rawEnv) ? rawEnv : 'invalid',
  scale: Number.isFinite(rawScale) && rawScale > 0 && rawScale <= 1 ? rawScale : 1,
};

/** Fails closed: every target, the key, the metrics token and the scale must be valid before the first request. */
export function checkConfig() {
  if (config.environment === 'invalid' || /^prod/.test(config.environment)) {
    throw new TargetRefused('LOAD_ENVIRONMENT is production or not a plain name: load tools never run against production');
  }
  parseAllowedHost(config.allowedHost);
  if (config.storefronts.length === 0) throw new Error('LOAD_STOREFRONT_URLS is not set');
  if (config.api === '') throw new Error('LOAD_API_URL is not set');
  if (config.metrics === '') throw new Error('LOAD_METRICS_URL is not set: the API p95 comes from its internal metrics listener');
  config.storefronts.concat([config.api, config.metrics]).forEach((url) => {
    const { rest } = assertAllowedTarget(url, config.allowedHost);
    if (rest !== '') throw new Error('load targets must be an origin only (no path, query or fragment)');
  });
  if (!__ENV.STOREFRONT_API_KEY) throw new Error('STOREFRONT_API_KEY is not set');
  if (!__ENV.METRICS_TOKEN) throw new Error('METRICS_TOKEN is not set: without it the API p95 cannot be measured');
  if (!(rawScale > 0 && rawScale <= 1)) throw new Error('LOAD_SCALE must be above 0 and at most 1');
}

/** A run id that is safe in an Idempotency-Key (`[a-z0-9]`, storefront and API rules) and finds the run's orders. */
export function newRunId() {
  const rand = Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0');
  return `${Date.now().toString(36)}${rand}`;
}
