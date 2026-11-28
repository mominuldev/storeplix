import { expect, request, test } from '@playwright/test';
import { urls } from '../support/api';

/**
 * PHASE-9A §4, P9A-4, P9A-10, P9A-13, S351–S353 (machine endpoints, through HTTP only):
 *  - `GET /api/v1/health/ready` shape (status, version, time, five named checks with status + duration only), no-store,
 *    no hostnames / ports / driver names / exception text;
 *  - `X-Request-Id` on every API response (200, 204, 401, 404, 422), a valid inbound id kept, invalid ones (quotes,
 *    spaces, too short, too long) replaced; CORS exposes the header;
 *  - `GET /api/v1/internal/metrics` (METRICS_TOKEN set on this stack): 401 without / with a wrong bearer, 200 Prometheus
 *    text with the right one, no tenant / store / user / host / ip labels;
 *  - storefront `GET /api/health` and pages carry `x-request-id` (kept / replaced like the API).
 * The "empty METRICS_TOKEN → 404" case needs a server started without the token (checked by hand in the QA report and
 * by Pest). Set METRICS_TOKEN in the env of this run (same value as the API) for the 200 case.
 */
const API = urls.api;
const SF = process.env.STOREFRONT_URL ?? 'http://demo.localhost:3010';
const SF_ORIGIN = new URL(SF).origin.replace(/\/\/[^.]+\./, '//');
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

test('readiness: 200 shape, five checks, no-store, nothing that names a host or driver', async () => {
  const ctx = await request.newContext();
  const res = await ctx.get(`${API}/api/v1/health/ready`);
  expect(res.status()).toBe(200);
  expect(res.headers()['cache-control']).toContain('no-store');
  expect(res.headers()['x-request-id']).toMatch(ULID);
  const body = await res.json();
  expect(Object.keys(body.data).sort()).toEqual(['checks', 'status', 'time', 'version']);
  expect(body.data.status).toBe('ready');
  expect(body.data.checks.map((c: { name: string }) => c.name)).toEqual(['database', 'redis', 'queue', 'storage', 'gotenberg']);
  for (const c of body.data.checks) {
    expect(Object.keys(c).sort()).toEqual(['duration_ms', 'name', 'status']);
    expect(['ok', 'fail', 'skipped']).toContain(c.status);
    expect(Number.isInteger(c.duration_ms)).toBe(true);
  }
  const text = JSON.stringify(body);
  for (const leak of ['127.0.0.1', 'localhost', ':6379', ':5432', 'sqlite', 'pgsql', 'redis://', 'phpredis', 'Exception', 'gotenberg:3000']) expect(text).not.toContain(leak);
  // Liveness unchanged, also with an id.
  const live = await ctx.get(`${API}/api/v1/health`);
  expect([live.status(), (await live.json()).data.status]).toEqual([200, 'ok']);
  expect(live.headers()['x-request-id']).toMatch(ULID);
  await ctx.dispose();
});

test('X-Request-Id on 200 / 204 / 401 / 404 / 422; valid inbound kept, invalid replaced; CORS exposes it', async () => {
  const ctx = await request.newContext({ extraHTTPHeaders: { Accept: 'application/json' } });
  const cases: Array<[string, string, number, unknown?]> = [
    ['GET', '/api/v1/health', 200],
    ['GET', '/sanctum/csrf-cookie', 204],
    ['GET', '/api/v1/auth/me', 401],
    ['GET', '/api/v1/definitely-not-a-route', 404],
    ['POST', '/api/v1/auth/forgot-password', 422, {}],
  ];
  for (const [method, path, status, data] of cases) {
    const fresh = await ctx.fetch(`${API}${path}`, { method, data, failOnStatusCode: false });
    expect(fresh.status(), `${method} ${path}`).toBe(status);
    expect(fresh.headers()['x-request-id'], `${method} ${path}`).toMatch(ULID);
    const kept = await ctx.fetch(`${API}${path}`, { method, data, headers: { 'X-Request-Id': 'qa9a-req.ID_0001' }, failOnStatusCode: false });
    expect(kept.headers()['x-request-id'], `${method} ${path} kept`).toBe('qa9a-req.ID_0001');
  }
  for (const bad of ['short', 'has space inside', 'quote"inside1', 'x'.repeat(65), 'semi;colon;id', '<script>id</script>']) {
    const r = await ctx.get(`${API}/api/v1/health`, { headers: { 'X-Request-Id': bad } });
    expect(r.headers()['x-request-id'], JSON.stringify(bad)).toMatch(ULID);
  }
  const ok64 = 'a'.repeat(64);
  expect((await ctx.get(`${API}/api/v1/health`, { headers: { 'X-Request-Id': ok64 } })).headers()['x-request-id']).toBe(ok64);
  // CORS: the SPAs can read the header (exposed_headers).
  const cors = await ctx.get(`${API}/api/v1/health`, { headers: { Origin: 'http://localhost:5183' } });
  // Only when this stack allows the origin (CORS_ALLOWED_ORIGINS; empty locally, the SPAs use the same-origin proxy).
  if (cors.headers()['access-control-allow-origin']) expect((cors.headers()['access-control-expose-headers'] ?? '').toLowerCase()).toContain('x-request-id');
  await ctx.dispose();
});

test('metrics: 401 without or with a wrong bearer; Prometheus text with the right one; no per-merchant labels', async () => {
  const ctx = await request.newContext();
  const url = `${API}/api/v1/internal/metrics`;
  const none = await ctx.get(url);
  expect([none.status(), (await none.json()).error?.code]).toEqual([401, 'unauthenticated']);
  expect(none.headers()['x-request-id']).toMatch(ULID);
  const wrong = await ctx.get(url, { headers: { Authorization: 'Bearer not-the-token-0123456789abcdef0123' } });
  expect(wrong.status()).toBe(401);
  const basic = await ctx.get(url, { headers: { Authorization: `Basic ${Buffer.from(`x:${process.env.METRICS_TOKEN ?? ''}`).toString('base64')}` } });
  expect(basic.status()).toBe(401);
  const token = process.env.METRICS_TOKEN;
  test.skip(!token, 'METRICS_TOKEN not set for this run');
  const okRes = await ctx.get(url, { headers: { Authorization: `Bearer ${token}` } });
  expect(okRes.status()).toBe(200);
  expect(okRes.headers()['content-type']).toContain('text/plain; version=0.0.4');
  expect(okRes.headers()['cache-control']).toContain('no-store');
  const text = await okRes.text();
  const families = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line.startsWith('# HELP ') || line.startsWith('# TYPE ')) {
      families.add(line.split(' ')[2]!);
      continue;
    }
    expect(line, 'sample line').toMatch(/^[a-zA-Z_:][a-zA-Z0-9_:]*(\{([a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\.)*",?)*\})? -?[0-9.eE+-]+|NaN|\+Inf$/);
    const labels = line.match(/\{(.*)\}/)?.[1] ?? '';
    for (const forbidden of ['tenant', 'store', 'user', 'host', 'ip=', 'ip"', 'email', 'phone']) expect(labels, line).not.toMatch(new RegExp(`(^|,)${forbidden.replace(/[="]/g, '')}[a-z_]*=`));
  }
  for (const f of ['storeplix_http_requests_total', 'storeplix_http_request_duration_seconds', 'storeplix_queue_size', 'storeplix_provider_calls_total', 'storeplix_component_status', 'storeplix_alert_rule_firing', 'storeplix_build_info', 'storeplix_scheduler_heartbeat_timestamp_seconds']) {
    expect(families, f).toContain(f);
  }
  // Route label is the route name, never a raw URI with ids.
  expect(text).not.toMatch(/route="\/api\/v1\//);
  expect(text).not.toMatch(/[0-9a-z]{26}/);
  await ctx.dispose();
});

test('storefront: /api/health and pages carry x-request-id (kept when valid, replaced otherwise)', async () => {
  const ctx = await request.newContext();
  const h = await ctx.get(`${SF_ORIGIN}/api/health`);
  expect(h.status()).toBe(200);
  const body = await h.json();
  expect(Object.keys(body.data).sort()).toEqual(['status', 'time', 'version']);
  expect(body.data.status).toBe('ok');
  expect(h.headers()['x-request-id']).toMatch(ULID);
  expect(h.headers()['cache-control'] ?? '').toContain('no-store');
  // Also on a shop host and an unknown host, no API call needed.
  for (const base of [SF, SF.replace(/\/\/[^.]+\./, '//qa9a-unknown-shop.')]) {
    const page = await ctx.get(`${base}/`, { failOnStatusCode: false });
    expect(page.headers()['x-request-id'], base).toMatch(ULID);
    const kept = await ctx.get(`${base}/`, { headers: { 'X-Request-Id': 'qa9a-sf-0000001' }, failOnStatusCode: false });
    expect(kept.headers()['x-request-id']).toBe('qa9a-sf-0000001');
    const bad = await ctx.get(`${base}/`, { headers: { 'X-Request-Id': 'bad "id" <x>' }, failOnStatusCode: false });
    expect(bad.headers()['x-request-id']).toMatch(ULID);
  }
  const hh = await ctx.get(`${SF}/api/health`, { headers: { 'X-Request-Id': 'qa9a-sf-health1' } });
  expect([hh.status(), hh.headers()['x-request-id']]).toEqual([200, 'qa9a-sf-health1']);
  await ctx.dispose();
});
