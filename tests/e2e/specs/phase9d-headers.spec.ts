import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { API_DIR, api, demoSession, signInDashboard, tinker, unique, urls, type Session } from '../support/api';
import { adminLogin, adminUrl, reseedSuperAdmin, signInAdminApp, type AdminSession } from '../support/admin';
import { storefrontKey } from '../support/catalog';
import { browserHost, setupShop, type CommerceShop } from '../support/commerce';
import { createExpense, fetchRaw, receiptLink, tinyPdf, uploadReceipt } from '../support/expenses';
import { blockTagHosts, META_PIXEL_ID, putIntegration, token } from '../support/integrations';
import { purchasingShop, today } from '../support/purchasing';

/**
 * PHASE-9D §2, §8 QA (9d-A gate; S388–S393, AC 1–2): security headers and CSP on every surface, in a real browser.
 *
 * Stack (TESTING.md §2f): the API under test on API_URL; the storefront as a PRODUCTION build (`next start`, so no
 * `'unsafe-eval'`) on :3010 with `CSP_MODE_STOREFRONT` = SF_CSP_MODE (default report-only) and
 * `CSP_REPORT_SAMPLE_RATE=1`; both SPAs BUILT and served by nginx with the production templates + snippet
 * (MERCHANT_URL / ADMIN_URL, e.g. http://app.localhost:18080 / http://admin.localhost:18080) with /api proxied to the API.
 * Run the file once per storefront mode (restart `next start` with the other CSP_MODE_STOREFRONT in between).
 *
 *  - Storefront: header set + exact mode headers, a fresh nonce per response, the nonce on every <script>, no
 *    unsafe-inline / unsafe-eval / strict-dynamic in script-src, tracking hosts only for the shop's own pixels (a shop
 *    with none, one with Meta), zero `securitypolicyviolation` events over home, collection, product, cart, checkout,
 *    thank-you, track, search, 404, coming soon and the preview framed by the editor origin; 400 for a bad host.
 *  - SPAs: header set + CSP per mode; zero CSP violations on /login and the main signed-in routes (merchant incl. the
 *    theme editor; a `frame-src` refusal of the *http* local storefront preview is the one expected local artefact,
 *    production previews are https, see the report).
 *  - API: header baseline on anonymous + authenticated JSON (no-store), nginx-proxied JSON (no second CSP) and a PDF
 *    download (its own sandbox CSP kept).
 *  - CSP report intake: storefront route 204 / 413 (length and chunked) / forwards → hourly count after
 *    `security:flush-csp-reports`, without query, token or path ids; SPA route 204 / 413 / 429 `rate_limited`.
 */
// Not serial: one failing check must not hide the others (a failure restarts the worker and re-creates the shops).
test.describe.configure({ mode: 'default' });

const SF_MODE = (process.env.SF_CSP_MODE ?? 'report-only') as 'report-only' | 'enforce';
const SF_PORT = Number(new URL(urls.storefront).port || 80);
const MERCHANT = urls.merchant;
const ADMIN = adminUrl;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const PERMISSIONS =
  'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), browsing-topics=()';
const TRACKING = /facebook|google|tiktok|googletagmanager/;

// ------------------------------------------------------------------------------------------------- helpers
interface Raw {
  rawNames: string[];
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Plain HTTP to 127.0.0.1 with an explicit Host header (Node does not resolve *.localhost everywhere). */
function raw(
  port: number,
  host: string,
  path: string,
  o: { method?: string; headers?: Record<string, string>; body?: string | Buffer; chunked?: boolean } = {},
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: host, ...(o.headers ?? {}) };
    if (o.body !== undefined && !o.chunked) headers['Content-Length'] = String(Buffer.byteLength(o.body));
    const req = http.request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ rawNames: res.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()), status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (o.body !== undefined) {
      if (o.chunked) {
        // several writes without Content-Length = Transfer-Encoding: chunked
        const b = Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body);
        for (let i = 0; i < b.length; i += 4096) req.write(b.subarray(i, i + 4096));
      } else req.write(o.body);
    }
    req.end();
  });
}

const h1 = (h: http.IncomingHttpHeaders, k: string): string | undefined => {
  const v = h[k.toLowerCase()];
  return Array.isArray(v) ? v.join(', ') : v;
};

/** directive → sources */
function parsePolicy(policy: string | undefined | null): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const part of (policy ?? '').split(';')) {
    const [name, ...rest] = part.trim().split(/\s+/);
    if (name) m.set(name.toLowerCase(), rest);
  }
  return m;
}

function expectSharedHeaders(get: (k: string) => string | undefined | null, where: string, coop: string, xfo = true) {
  expect.soft(get('x-content-type-options'), `${where}: nosniff`).toBe('nosniff');
  expect.soft(get('permissions-policy'), `${where}: Permissions-Policy`).toBe(PERMISSIONS);
  expect.soft(get('cross-origin-opener-policy'), `${where}: COOP`).toBe(coop);
  expect.soft(get('referrer-policy'), `${where}: Referrer-Policy`).toMatch(/^(strict-origin-when-cross-origin|no-referrer)$/);
  if (xfo) expect.soft(get('x-frame-options'), `${where}: XFO`).toBe('DENY');
  expect.soft(get('x-powered-by') ?? null, `${where}: no X-Powered-By`).toBeNull();
  expect.soft(get('x-xss-protection') ?? null, `${where}: no X-XSS-Protection`).toBeNull();
  expect.soft(get('strict-transport-security') ?? null, `${where}: no HSTS on http/localhost`).toBeNull();
}

/**
 * Storefront page: the mode headers (P9D-4, §2.1 amendment), nonce shape and use, script-src rules, the shop's
 * tracking hosts. Returns the nonce.
 */
function checkStorefrontPage(r: Raw, where: string, expectTracking: 'none' | 'meta'): string {
  const enforced = h1(r.headers, 'content-security-policy');
  const ro = h1(r.headers, 'content-security-policy-report-only');
  let full: string | undefined;
  if (SF_MODE === 'report-only') {
    expect(ro, `${where}: report-only header`).toBeTruthy();
    // amendment: the enforced header is framing + script-src-attr nonce only
    expect(enforced, `${where}: enforced header in report-only`).toMatch(/^frame-ancestors [^;]+; script-src-attr 'nonce-[A-Za-z0-9+/]{22}=='$/);
    full = ro;
  } else {
    expect(ro ?? null, `${where}: no report-only header in enforce`).toBeNull();
    full = enforced;
  }
  const p = parsePolicy(full);
  const script = p.get('script-src') ?? [];
  const nonces = script.filter((s) => s.startsWith("'nonce-"));
  expect(nonces, `${where}: one nonce`).toHaveLength(1);
  const nonce = nonces[0]!.slice(7, -1);
  expect(nonce, `${where}: 128-bit base64 nonce`).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  expect(script, `${where}: script-src`).not.toContain("'unsafe-inline'");
  expect(script, `${where}: script-src (production build)`).not.toContain("'unsafe-eval'");
  expect(script, `${where}: script-src`).not.toContain("'strict-dynamic'");
  expect(p.get('style-src'), `${where}: style-src`).toEqual(["'self'", `'nonce-${nonce}'`]);
  expect(p.get('object-src')).toEqual(["'none'"]);
  expect(p.get('base-uri')).toEqual(["'self'"]);
  expect(p.get('frame-src')).toEqual(["'none'"]);
  expect(p.get('form-action')).toEqual(["'self'"]);
  expect(p.has('upgrade-insecure-requests'), `${where}: no upgrade-insecure-requests on *.localhost`).toBe(false);
  if (SF_MODE === 'report-only') expect(enforced).toContain(`'nonce-${nonce}'`);
  // sample rate 1 → every response carries the report directives + Reporting-Endpoints
  expect(p.get('report-uri'), `${where}: report-uri (sample rate 1)`).toEqual(['/api/csp-report']);
  expect(p.get('report-to')).toEqual(['csp']);
  expect(h1(r.headers, 'reporting-endpoints')).toBe('csp="/api/csp-report"');

  const tracking = [...script, ...(p.get('img-src') ?? []), ...(p.get('connect-src') ?? [])].filter((s) => TRACKING.test(s));
  if (expectTracking === 'none') expect(tracking, `${where}: no tracking host for a shop without pixels`).toEqual([]);
  else {
    expect(script.filter((s) => TRACKING.test(s)), `${where}: script hosts = Meta only`).toEqual(['https://connect.facebook.net']);
    expect(tracking.filter((s) => /google|tiktok/.test(s)), `${where}: no GA4/TikTok host`).toEqual([]);
    expect(p.get('img-src'), `${where}: Meta image host`).toContain('https://www.facebook.com');
  }

  // every <script> carries this response's nonce (JSON-LD is data, not executed, but Next nonces it too)
  if (r.body) {
    const tags = r.body.match(/<script\b[^>]*>/gi) ?? [];
    const missing = tags.filter((t) => !t.includes(`nonce="${nonce}"`) && !/type="application\/ld\+json"/i.test(t));
    expect(missing, `${where}: <script> without the nonce`).toEqual([]);
  }
  expectSharedHeaders((k) => h1(r.headers, k), where, 'same-origin-allow-popups');
  return nonce;
}

/** Collects CSP violations in every frame of the page (securitypolicyviolation + Chromium console refusals). */
async function watchCsp(page: Page): Promise<string[]> {
  const seen: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener(
      'securitypolicyviolation',
      (e) => console.warn(`[qa-csp] ${e.disposition} ${e.effectiveDirective} ${e.blockedURI || '-'} @ ${location.origin}${location.pathname}`),
      true,
    );
  });
  page.on('console', (m) => {
    const t = m.text();
    if (t.startsWith('[qa-csp]') || /Content Security Policy/i.test(t)) seen.push(t);
  });
  return seen;
}

const settle = (page: Page) => page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);

function artisan(...args: string[]): string {
  return execFileSync('php', ['artisan', ...args], { cwd: API_DIR, stdio: 'pipe' }).toString();
}

function cspRows(where: string): Json[] {
  const out = tinker(`echo json_encode(Illuminate\\Support\\Facades\\DB::table('csp_violation_counts')->where(${where})->get());`);
  return JSON.parse(out.trim().split('\n').pop() || '[]') as Json[];
}

// ------------------------------------------------------------------------------------------------- fixtures
let plain: CommerceShop;
let pixel: CommerceShop;
let draft: CommerceShop;
let demo: Session;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  plain = await setupShop('p9dhp');
  browserHost(plain);
  pixel = await purchasingShop('p9dhm', 'growth', 20);
  browserHost(pixel);
  const meta = await putIntegration(pixel.s, 'meta_pixel', { settings: { pixel_id: META_PIXEL_ID }, credentials: { access_token: token('meta') } });
  expect(meta.status).toMatch(/^(connected|needs_attention)$/);
  draft = await setupShop('p9dhd', { publish: false });
  browserHost(draft);
  demo = await demoSession();
});
test.afterAll(() => {
  plain?.cleanup();
  pixel?.cleanup();
  draft?.cleanup();
});

// ------------------------------------------------------------------------------------------------- storefront
test.describe(`storefront (${SF_MODE})`, () => {
  test('headers: mode, fresh nonce per response, nonce on every script, no unsafe script-src, pixel hosts per shop', async () => {
    test.setTimeout(90_000);
    const a = await raw(SF_PORT, `${plain.localHost}:${SF_PORT}`, '/');
    expect(a.status).toBe(200);
    const n1 = checkStorefrontPage(a, 'plain /', 'none');
    const b = await raw(SF_PORT, `${plain.localHost}:${SF_PORT}`, '/');
    const n2 = checkStorefrontPage(b, 'plain / again', 'none');
    expect(n2, 'fresh nonce per response').not.toBe(n1);

    // The proxy learns the pixels from the host-profile cache (15 s TTL): poll until the Meta host shows.
    await expect
      .poll(async () => h1((await raw(SF_PORT, `${pixel.localHost}:${SF_PORT}`, '/')).headers, SF_MODE === 'enforce' ? 'content-security-policy' : 'content-security-policy-report-only') ?? '', {
        timeout: 30_000,
        intervals: [1000, 2000, 5000],
      })
      .toContain('https://connect.facebook.net');
    const m = await raw(SF_PORT, `${pixel.localHost}:${SF_PORT}`, '/');
    checkStorefrontPage(m, 'meta /', 'meta'); // the base tag itself is client-injected (checked in the browser test)

    for (const path of [`/c/${plain.category.slug}`, `/products/${plain.variable.slug}`, '/cart', '/track', '/search?q=kurta', '/no-such-page-qa']) {
      const r = await raw(SF_PORT, `${plain.localHost}:${SF_PORT}`, path);
      expect([200, 404], `${path} ${r.status}`).toContain(r.status);
      checkStorefrontPage(r, `plain ${path} (${r.status})`, 'none');
    }
    // coming soon (draft store) gets the same policy
    const cs = await raw(SF_PORT, `${draft.localHost}:${SF_PORT}`, '/');
    checkStorefrontPage(cs, 'coming soon', 'none');
    expect(cs.body).toMatch(/coming soon/i);

    // token paths keep no-referrer; private commerce paths are no-store
    const pay = await raw(SF_PORT, `${plain.localHost}:${SF_PORT}`, '/pay/qa-not-a-real-token-123');
    expect(h1(pay.headers, 'referrer-policy')).toBe('no-referrer');
    expect(h1(pay.headers, 'cache-control')).toMatch(/no-store/);

    // invalid host → 400 with the policy and the shared set; no reflection
    const bad = await raw(SF_PORT, 'bad_host!!', '/');
    expect(bad.status).toBe(400);
    expect(h1(bad.headers, SF_MODE === 'enforce' ? 'content-security-policy' : 'content-security-policy-report-only')).toContain("script-src 'self' 'nonce-");
    expectSharedHeaders((k) => h1(bad.headers, k), '400', 'same-origin-allow-popups');

    // a client can't pick the nonce or the policy
    const forged = await raw(SF_PORT, `${plain.localHost}:${SF_PORT}`, '/', {
      headers: { 'x-nonce': 'AAAAAAAAAAAAAAAAAAAAAA==', 'Content-Security-Policy': "script-src 'unsafe-inline'" },
    });
    expect(forged.body).not.toContain('AAAAAAAAAAAAAAAAAAAAAA==');
    checkStorefrontPage(forged, 'forged request headers', 'none');

    // /api/health: shared headers, no page CSP
    const health = await raw(SF_PORT, `${plain.localHost}:${SF_PORT}`, '/api/health');
    expect(health.status).toBe(200);
    expect.soft(h1(health.headers, 'x-content-type-options')).toBe('nosniff');
  });

  test('zero CSP violations: home → collection → product → cart → checkout → thank-you → track, search, 404, Meta shop, coming soon', async ({ page }) => {
    test.setTimeout(180_000);
    const v = await watchCsp(page);
    const blocked = await blockTagHosts(page);
    const sfu = plain.storefront;
    const visited: string[] = [];
    const go = async (url: string) => {
      const res = await page.goto(url);
      await settle(page);
      visited.push(`${new URL(url).host}${new URL(url).pathname} ${res?.status()}`);
      return res;
    };
    await go(`${sfu}/`);
    await go(`${sfu}/c/${plain.category.slug}`);
    await go(`${sfu}/products/${plain.variable.slug}`);
    await page.getByRole('button', { name: 'L', exact: true }).click();
    await page.getByRole('button', { name: 'Add to cart' }).click();
    await expect.poll(async () => (await page.context().cookies(sfu)).some((c) => c.name === 'sp_cart')).toBe(true);
    await go(`${sfu}/cart`);
    await expect(page.getByText('QA Cotton Kurta').first()).toBeVisible();
    await page.getByRole('link', { name: 'Checkout' }).first().click();
    await expect(page).toHaveURL(/\/checkout$/);
    await settle(page);
    visited.push('checkout');
    await page.getByLabel('Full name').fill('Rahim Uddin');
    await page.getByLabel('Mobile number').fill(`017${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`);
    await page.getByLabel('Division').selectOption('dhaka');
    await page.getByLabel('District').selectOption('dhaka');
    await page.getByLabel('Upazila / Thana').selectOption('dhaka-dhanmondi');
    await page.getByLabel('House, road, flat').fill('House 12, Road 7A, Flat 4B');
    await page.getByRole('button', { name: /Place order/ }).click();
    await expect(page).toHaveURL(/\/checkout\/thank-you$/, { timeout: 30_000 });
    await settle(page);
    visited.push('thank-you');
    await page.getByRole('link', { name: /Track this order/i }).first().click().catch(() => undefined);
    await settle(page);
    await go(`${sfu}/track`);
    await go(`${sfu}/search?q=kurta`);
    await go(`${sfu}/no-such-page-qa`);
    await go(`${pixel.storefront}/`);
    await expect(page.locator('script[data-sp-tag="meta_pixel"]')).toHaveCount(1);
    await go(`${pixel.storefront}/products/${pixel.variable.slug}`);
    await go(`${draft.storefront}/`);
    test.info().annotations.push({ type: 'visited', description: visited.join(' | ') });
    test.info().annotations.push({ type: 'tag requests aborted by the test', description: String(blocked.length) });
    expect(blocked.some((u) => u.includes('connect.facebook.net')), 'Meta loader requested (allowed by CSP, aborted by the test)').toBe(true);
    expect(v, v.join('\n')).toEqual([]);
  });

  test('preview framed by the editor origin: framing allowed only with the preview cookie, zero violations inside the frame', async ({ page, context }) => {
    test.setTimeout(90_000);
    const t = await api(demo, 'POST', `/stores/${demo.storeId}/preview-token`, {});
    expect(t.status, JSON.stringify(t.json)).toBe(201);
    const previewUrl = new URL(t.json.data.url as string);
    previewUrl.searchParams.set('embed', '1');
    // A bare editor-like page on a loopback origin listed in STOREFRONT_EDITOR_ORIGINS (QA_FRAME_ORIGIN, default
    // http://app.localhost:18090). A route-fulfilled page can't be used: Chromium's Local Network Access check blocks
    // a fulfilled (address-less) document from framing a loopback host. The real editor (SPA test below) can't frame
    // the local http preview either: the production `frame-src https:` refuses http on purpose.
    const frameOrigin = new URL(process.env.QA_FRAME_ORIGIN ?? 'http://app.localhost:18090');
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>qa editor</title><iframe title="qa preview" src="${previewUrl.href}" style="width:1200px;height:800px"></iframe>`);
    });
    await new Promise<void>((ok) => server.listen(Number(frameOrigin.port), '127.0.0.1', ok));
    test.info().attach('frame origin', { body: frameOrigin.origin });
    const v = await watchCsp(page);
    await blockTagHosts(page);
    const framed = page.waitForResponse((r) => r.url().startsWith(previewUrl.origin) && r.request().resourceType() === 'document' && r.status() === 200, { timeout: 30_000 });
    try {
      await page.goto(`${frameOrigin.origin}/`);
    } finally {
      setTimeout(() => server.close(), 15_000).unref();
    }
    const doc = await framed;
    const headers = doc.headers();
    const fa = (parsePolicy(headers['content-security-policy']).get('frame-ancestors') ?? []).join(' ');
    expect(fa, 'preview frame-ancestors = self + editor origins').toContain(frameOrigin.origin);
    expect(fa).not.toContain('18091');
    expect(headers['x-frame-options'] ?? null).toBeNull();
    const frame = page.frameLocator('iframe[title="qa preview"]');
    await expect(frame.locator('[data-sp-section-id]').first()).toBeVisible({ timeout: 20_000 });
    await settle(page);
    expect(v, v.join('\n')).toEqual([]);
    // the same page without the preview cookie is never frameable
    const plainHome = await raw(SF_PORT, `${plain.localHost}:${SF_PORT}`, '/');
    // report-only: the enforced header is the short `frame-ancestors …; script-src-attr …` one; enforce: the full policy
    expect(parsePolicy(h1(plainHome.headers, 'content-security-policy')).get('frame-ancestors')).toEqual(["'none'"]);
    expect(h1(plainHome.headers, 'x-frame-options')).toBe('DENY');
  });

  test('CSP report route: 204, 413 (length and chunked), forwards → hourly count after flush, nothing identifying stored', async () => {
    test.setTimeout(90_000);
    const host = `${plain.localHost}:${SF_PORT}`;
    const origin = `https://qa-${unique('').toLowerCase()}.example.com`;
    const legacy = JSON.stringify({
      'csp-report': {
        'document-uri': `${plain.storefront}/pay/QASECRETTOKEN123?x=QAQUERY`,
        referrer: `${plain.storefront}/cart?ref=QAREF`,
        'violated-directive': 'script-src-elem',
        'effective-directive': 'script-src-elem',
        'original-policy': "script-src 'self'",
        disposition: SF_MODE === 'enforce' ? 'enforce' : 'report',
        'blocked-uri': `${origin}/evil.js?token=QATOKENQUERY`,
        'line-number': 12,
        'source-file': `${plain.storefront}/pay/QASECRETTOKEN123`,
        'script-sample': 'alert(QASAMPLE)',
        'status-code': 200,
      },
    });
    const reporting = JSON.stringify([
      { type: 'csp-violation', age: 1, url: `${plain.storefront}/products/qa-slug-xyz`, user_agent: 'QA-UA', body: { documentURL: `${plain.storefront}/products/qa-slug-xyz`, effectiveDirective: 'img-src', blockedURL: `${origin}/pixel.gif`, disposition: 'report', sample: '' } },
    ]);
    for (const [type, body] of [['application/csp-report', legacy], ['application/reports+json', reporting]] as const) {
      const r = await raw(SF_PORT, host, '/api/csp-report', { method: 'POST', headers: { 'Content-Type': type }, body });
      expect([type, r.status]).toEqual([type, 204]);
      expect(r.body).toBe('');
    }
    // garbage / wrong type: still 204 (no oracle), nothing forwarded
    for (const [type, body] of [['text/plain', legacy], ['application/json', '{not json'], ['application/json', '[]']] as const) {
      expect((await raw(SF_PORT, host, '/api/csp-report', { method: 'POST', headers: { 'Content-Type': type }, body })).status).toBe(204);
    }
    const big = JSON.stringify({ 'csp-report': { 'blocked-uri': 'x'.repeat(17_000) } });
    expect((await raw(SF_PORT, host, '/api/csp-report', { method: 'POST', headers: { 'Content-Type': 'application/csp-report' }, body: big })).status).toBe(413);
    expect((await raw(SF_PORT, host, '/api/csp-report', { method: 'POST', headers: { 'Content-Type': 'application/csp-report' }, body: big, chunked: true })).status).toBe(413);
    // a GET is not a report
    expect((await raw(SF_PORT, host, '/api/csp-report')).status).toBe(405);

    const flushed = artisan('security:flush-csp-reports');
    expect(flushed).toMatch(/Wrote \d+ CSP group row/);
    const rows = cspRows(`'blocked', '${origin}'`);
    test.info().annotations.push({ type: 'csp rows', description: JSON.stringify(rows.map((r) => [r.app, r.disposition, r.directive, r.page, r.count])) });
    expect(rows.map((r) => [r.app, r.directive, r.page, Number(r.count)]).sort()).toEqual(
      [
        ['storefront', 'img-src', '/products/[slug]', 1],
        ['storefront', 'script-src-elem', '/pay/[token]', 1],
      ].sort(),
    );
    const dump = JSON.stringify(rows);
    for (const secret of ['QASECRETTOKEN123', 'QAQUERY', 'QAREF', 'QATOKENQUERY', 'QASAMPLE', 'QA-UA', 'qa-slug-xyz', plain.localHost]) expect(dump).not.toContain(secret);
    // idempotent: flushing again sets, never adds
    artisan('security:flush-csp-reports');
    expect(cspRows(`'blocked', '${origin}'`).map((r) => Number(r.count))).toEqual([1, 1]);
  });
});

// ------------------------------------------------------------------------------------------------- API
test.describe('API headers', () => {
  test('JSON (anonymous, authenticated no-store, through the SPA host without a second CSP) and a PDF download', async () => {
    test.setTimeout(90_000);
    const anon = await fetch(`${urls.api}/api/v1/health`);
    const g = (k: string) => anon.headers.get(k);
    expectSharedHeaders(g, 'API /health', 'same-origin');
    expect(g('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    expect(g('cache-control')).not.toMatch(/no-store/);

    const nf = await fetch(`${urls.api}/api/v1/no-such-route-qa`);
    expect(nf.status).toBe(404);
    expectSharedHeaders((k) => nf.headers.get(k), 'API 404', 'same-origin');
    expect(nf.headers.get('content-security-policy')).toContain("default-src 'none'");

    const me = await api(demo, 'GET', '/auth/me');
    expect(me.status).toBe(200);
    // through nginx (SPA host): Laravel's CSP only, never the SPA policy on top, and no duplicates
    const viaSpa = await raw(Number(new URL(MERCHANT).port), new URL(MERCHANT).host, '/api/v1/health');
    expect(h1(viaSpa.headers, 'content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    expect(h1(viaSpa.headers, 'content-security-policy-report-only') ?? null).toBeNull();
    for (const k of ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'permissions-policy', 'cross-origin-opener-policy', 'content-security-policy']) {
      expect(viaSpa.rawNames.filter((n) => n === k), `${k} sent once`).toHaveLength(1);
    }

    // authenticated JSON: no-store, private (cookie session through the merchant origin)
    const { apiCall } = await import('../support/api');
    const auth = await apiCall(demo, 'GET', '/auth/me');
    expect(auth.headers['cache-control']).toMatch(/no-store/);
    expect(auth.headers['cache-control']).toMatch(/private/);
    expect(auth.headers['x-content-type-options']).toBe('nosniff');
    expect(auth.headers['x-powered-by']).toBeUndefined();

    // PDF download: its own sandbox CSP kept, shared set present
    const receipt = await uploadReceipt(pixel.s, { name: 'qa-9d.pdf', mimeType: 'application/pdf', buffer: tinyPdf('QA 9d') });
    const e = await createExpense(pixel.s, { amount: 10000, category: 'packaging', paid_from: 'cash', spent_on: today(), note: 'QA 9d pdf', receipt_id: receipt.id });
    const { link } = await receiptLink(pixel.s, e.id);
    const pdf = await fetchRaw(link.url as string);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toMatch(/application\/pdf/);
    expect(pdf.headers.get('content-security-policy')).toContain('sandbox');
    expectSharedHeaders((k) => pdf.headers.get(k), 'PDF download', 'same-origin', false);
    test.info().annotations.push({ type: 'pdf headers', description: JSON.stringify(Object.fromEntries(pdf.headers)) });
  });
});

test.describe('API headers over HTTP/1.0', () => {
  // P9DA-QA-2 (fixed): over HTTP/1.0 Symfony's prepare() turns the computed `no-cache, private` into
  // `private, must-revalidate`; SecurityHeaders now treats that default as unset too, so `no-store` is kept.
  test('authenticated JSON over HTTP/1.0 keeps no-store', async () => {
    const state = JSON.parse((await import('node:fs')).readFileSync(demo.storageState, 'utf8')) as { cookies: { name: string; value: string; domain: string }[] };
    const cookie = state.cookies.filter((c) => c.domain.includes('localhost')).map((c) => `${c.name}=${c.value}`).join('; ');
    const api = new URL(urls.api);
    const net = await import('node:net');
    const head = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(Number(api.port || 80), '127.0.0.1', () => {
        sock.write(`GET /api/v1/auth/me HTTP/1.0\r\nHost: ${api.host}\r\nAccept: application/json\r\nReferer: ${MERCHANT}/\r\nCookie: ${cookie}\r\n\r\n`);
      });
      let buf = '';
      sock.on('data', (d) => (buf += d.toString('utf8')));
      sock.on('end', () => resolve(buf.split('\r\n\r\n')[0] ?? ''));
      sock.on('error', reject);
    });
    expect(head).toMatch(/^HTTP\/1\.[01] 200/);
    expect(head).toMatch(/^cache-control: .*no-store/im);
  });
});

// ------------------------------------------------------------------------------------------------- SPAs
async function spaDoc(base: string, app: 'merchant' | 'admin') {
  const u = new URL(base);
  const r = await raw(Number(u.port || 80), u.host, '/login');
  expect(r.status).toBe(200);
  expectSharedHeaders((k) => h1(r.headers, k), `${app} /login`, 'same-origin');
  const csp = h1(r.headers, 'content-security-policy') ?? h1(r.headers, 'content-security-policy-report-only');
  const p = parsePolicy(csp);
  expect(p.get('script-src'), `${app} script-src`).toEqual(["'self'"]);
  expect(p.get('frame-ancestors')).toEqual(["'none'"]);
  expect(p.get('frame-src')).toEqual(app === 'merchant' ? ['https:'] : ["'none'"]);
  expect(p.get('report-uri')).toEqual([`/api/v1/csp-reports?app=${app}`]);
  expect(h1(r.headers, 'reporting-endpoints')).toBe(`csp="/api/v1/csp-reports?app=${app}"`);
  expect(r.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  return { mode: h1(r.headers, 'content-security-policy') ? 'enforce' : 'report-only' };
}

async function visitAll(page: Page, base: string, routes: string[], v: string[], allow: (t: string) => boolean = () => false) {
  const bad: string[] = [];
  const expected: string[] = [];
  for (const route of routes) {
    const before = v.length;
    const res = await page.goto(`${base}${route}`);
    expect(res?.status(), route).toBe(200);
    await settle(page);
    await expect(page).not.toHaveURL(/\/login/);
    for (const t of v.slice(before)) (allow(t) ? expected : bad).push(`${route}: ${t}`);
  }
  return { bad, expected };
}

test.describe('SPAs through nginx (production snippet)', () => {
  test('merchant: header set, zero CSP violations on /login and the main routes incl. the theme editor', async ({ page, context }) => {
    test.setTimeout(240_000);
    const { mode } = await spaDoc(MERCHANT, 'merchant');
    test.info().annotations.push({ type: 'merchant CSP mode', description: mode });
    const v = await watchCsp(page);
    await page.goto(`${MERCHANT}/login`);
    await settle(page);
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(v, v.join('\n')).toEqual([]);
    await signInDashboard(context, demo);
    // Locally the preview is http://{shop}.localhost:3010; production frame-src `https:` refuses plain http on purpose.
    const httpPreview = (t: string) => /frame-src http:\/\/[a-z0-9-]+\.localhost:3010\b/.test(t) || /Framing 'http:\/\/[a-z0-9-]+\.localhost:3010\/' violates[^"]*"frame-src https:"/.test(t);
    const { bad, expected } = await visitAll(
      page,
      MERCHANT,
      ['/', '/orders', '/orders/new', '/products', '/products/new', '/customers', '/inventory', '/online-store', '/online-store/themes', '/online-store/editor', '/marketing', '/marketing/coupons/new', '/integrations', '/pos', '/inbox', '/settings/store', '/help'],
      v,
      httpPreview,
    );
    test.info().annotations.push({ type: 'expected local artefact (http preview)', description: expected.join(' | ') || 'none' });
    expect(bad, bad.join('\n')).toEqual([]);
  });

  test('admin: header set, zero CSP violations on /login and the main routes', async ({ page, context }) => {
    test.setTimeout(240_000);
    const { mode } = await spaDoc(ADMIN, 'admin');
    test.info().annotations.push({ type: 'admin CSP mode', description: mode });
    const v = await watchCsp(page);
    await page.goto(`${ADMIN}/login`);
    await settle(page);
    expect(v, v.join('\n')).toEqual([]);
    reseedSuperAdmin();
    const s: AdminSession = await adminLogin('admin-super-p9d-headers');
    await signInAdminApp(context, s);
    const { bad } = await visitAll(
      page,
      ADMIN,
      ['/', '/merchants', '/billing', '/revenue', '/domains', '/support', '/help-articles/new', '/integration-health', '/integration-health/incidents', '/integration-health/backups', '/audit-log', '/team', '/settings', '/sender-ids', '/impersonations'],
      v,
    );
    expect(bad, bad.join('\n')).toEqual([]);
  });

  test('storefront key route on the API: 204 for a known host, 404 for an unknown host, limiter per forwarded shopper IP', async () => {
    test.setTimeout(60_000);
    const key = storefrontKey();
    const post = (host: string, ip: string) =>
      fetch(`${urls.api}/api/v1/storefront/csp-reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/csp-report', 'X-Storefront-Key': key, 'X-Storefront-Host': host, 'X-Storefront-Client-Ip': ip },
        body: JSON.stringify({ 'csp-report': { 'effective-directive': 'img-src', 'blocked-uri': 'https://qa-limit.example.com/x' } }),
      });
    expect((await post(plain.apiHost, '203.0.113.7')).status).toBe(204);
    expect((await post('qa-unknown-host.storeplix.test', '203.0.113.7')).status).toBe(404);
    const noKey = await fetch(`${urls.api}/api/v1/storefront/csp-reports`, { method: 'POST', headers: { 'Content-Type': 'application/csp-report', 'X-Storefront-Host': plain.apiHost }, body: '{}' });
    expect([401, 403], `no key → ${noKey.status}`).toContain(noKey.status);
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;
    const st: number[] = [];
    for (let i = 0; i < 63; i++) st.push((await post(plain.apiHost, ip)).status);
    expect(st.filter((s) => s === 204).length).toBe(60);
    expect(st.slice(60)).toEqual([429, 429, 429]);
    // another shopper IP is not affected
    expect((await post(plain.apiHost, '203.0.113.99')).status).toBe(204);
  });
  test('SPA report route: 204 through the SPA host, counted per app; 413 over 16 KB; 429 rate_limited after 60/min', async () => {
    test.setTimeout(120_000);
    const origin = `https://qa-${unique('').toLowerCase()}.example.com`;
    const body = (app: string) =>
      JSON.stringify({ 'csp-report': { 'document-uri': `http://x/orders/01ARZ3NDEKTSV4RRFFQ69G5FAV?q=QAQ`, 'effective-directive': 'connect-src', 'blocked-uri': `${origin}/a?b=QAB`, disposition: 'enforce', app } });
    for (const [base, app] of [[MERCHANT, 'merchant'], [ADMIN, 'admin']] as const) {
      const u = new URL(base);
      const r = await raw(Number(u.port || 80), u.host, `/api/v1/csp-reports?app=${app}`, { method: 'POST', headers: { 'Content-Type': 'application/csp-report' }, body: body(app) });
      expect([app, r.status]).toEqual([app, 204]);
      expect(h1(r.headers, 'content-security-policy')).toContain("default-src 'none'");
    }
    // unknown app: 204, dropped
    const u = new URL(MERCHANT);
    expect((await raw(Number(u.port), u.host, '/api/v1/csp-reports?app=storefront', { method: 'POST', headers: { 'Content-Type': 'application/csp-report' }, body: body('x') })).status).toBe(204);
    artisan('security:flush-csp-reports');
    const rows = cspRows(`'blocked', '${origin}'`);
    expect(rows.map((r) => [r.app, r.directive, r.page, r.disposition, Number(r.count)]).sort()).toEqual(
      [
        ['admin', 'connect-src', 'other', 'enforce', 1],
        ['merchant', 'connect-src', '/orders/:orderId', 'enforce', 1],
      ].sort(),
    );
    expect(JSON.stringify(rows)).not.toMatch(/QAQ|QAB|01ARZ3NDEKTSV4RRFFQ69G5FAV/);

    // 413 (API directly and through nginx)
    const big = JSON.stringify({ 'csp-report': { 'blocked-uri': 'x'.repeat(17_000) } });
    const api413 = await fetch(`${urls.api}/api/v1/csp-reports?app=merchant`, { method: 'POST', headers: { 'Content-Type': 'application/csp-report' }, body: big });
    expect(api413.status).toBe(413);
    expect(((await api413.json()) as Json).error?.code).toBeTruthy();

    // limiter: 60/min per client IP → the 61st within the minute is 429 rate_limited (run last: it spends this IP's minute)
    const statuses: number[] = [];
    let limited: Json | null = null;
    for (let i = 0; i < 70; i++) {
      const r = await fetch(`${urls.api}/api/v1/csp-reports?app=admin`, { method: 'POST', headers: { 'Content-Type': 'application/csp-report' }, body: body('admin') });
      statuses.push(r.status);
      if (r.status === 429 && !limited) limited = { body: await r.json(), retry: r.headers.get('retry-after') };
      else await r.arrayBuffer();
    }
    test.info().annotations.push({ type: 'limiter', description: `${statuses.filter((s) => s === 204).length} × 204, ${statuses.filter((s) => s === 429).length} × 429` });
    expect(statuses.filter((s) => s === 204).length).toBeLessThanOrEqual(60);
    expect(statuses).toContain(429);
    expect(limited?.body?.error?.code).toBe('rate_limited');
    expect(limited?.retry).toBeTruthy();
  });

});
