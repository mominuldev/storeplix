import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type Browser } from '@playwright/test';
import { E2E_ROOT } from '../support/api';

/**
 * PHASE-9C §4 / §7 QA `phase9c-cache` (AC 3, S383) against the `loadtest` stack: two production-mode storefronts
 * (`next start`, 127.0.0.1:3020 and :3021) sharing `redis-cache`, the php-fpm API on :8020, and the shops from
 * `load:seed` (`load-NN.localhost`). See TESTING.md "Phase 9c".
 *
 *  1. Two hosts on the same URL, through the same storefront, never see each other's content (host-separated keys).
 *  2. A published change (an active product renamed through Eloquent, so the real observer → RevalidateStorefront job
 *     → queue → POST /api/revalidate path runs) shows on BOTH storefronts on a later request, never on the other shop,
 *     and the old content does not come back on repeated reloads.
 *
 * When the stack isn't running the whole file is SKIPPED with the reason; a skip is "not run", never a pass. Set
 * E2E_REQUIRE_LOAD_STACK=1 to make a missing stack a failure instead (gate runs).
 *
 * Chromium resolves *.localhost to loopback, so the browser sends `Host: load-01.localhost:3020` like a shopper would.
 */
test.describe.configure({ mode: 'serial' });

const SF = [process.env.LOAD_SF_A_URL ?? 'http://localhost:3020', process.env.LOAD_SF_B_URL ?? 'http://localhost:3021'];
const API = process.env.LOAD_API_URL ?? 'http://localhost:8020';
const KEY = process.env.LOAD_STOREFRONT_API_KEY ?? process.env.STOREFRONT_API_KEY ?? 'load-storefront-key-change-me';
/** `docker compose` project of the load stack (infrastructure/loadtest/load-stack.sh). */
const PROJECT = process.env.LOAD_COMPOSE_PROJECT ?? 'storeplix-load';
const SHOP_A = 'load-01.localhost';
const SHOP_B = 'load-02.localhost';
const PUBLISH_TIMEOUT_MS = 30_000;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const portOf = (base: string) => new URL(base).port;
const shopUrl = (base: string, host: string, path: string) => `http://${host}:${portOf(base)}${path}`;
/** How a name appears in `page.content()` (DOM serialisation escapes &, < and > in text). */
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Storefront API as the storefront server calls it (key + host), straight to the load API. */
async function sfApi(host: string, path: string): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${API}/api/v1${path}`, { headers: { Accept: 'application/json', 'X-Storefront-Key': KEY, 'X-Storefront-Host': host } });
  let json: Json = {};
  try {
    json = (await res.json()) as Json;
  } catch {
    /* not JSON */
  }
  return { status: res.status, json };
}

/**
 * PHP in the load API container (`php artisan tinker`), on the admin connection like support/api.ts `tinker()`.
 * Fixture work only; every value interpolated here is validated first.
 */
function loadTinker(code: string): string {
  const prelude = "Illuminate\\Support\\Facades\\DB::setDefaultConnection('pgsql_admin'); ";
  // LOAD_API_CONTAINER (e.g. storeplix-load-api-load-1): plain `docker exec`, for runs without the compose plugin.
  const container = process.env.LOAD_API_CONTAINER;
  if (container !== undefined && !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(container)) throw new Error('LOAD_API_CONTAINER is not a container name');
  const target = container ? ['exec', container] : ['compose', '-p', PROJECT, '--profile', 'loadtest', 'exec', '-T', 'api-load'];
  return execFileSync('docker', [...target, 'php', 'artisan', 'tinker', `--execute=${prelude}${code}`], {
    cwd: resolve(E2E_ROOT, '../..'),
    stdio: 'pipe',
    timeout: 60_000,
  }).toString();
}

/** Renames the shop's product with this slug (Eloquent save → StorefrontRevalidationObserver). Returns the old name. */
function renameProduct(host: string, slug: string, name: string): string {
  if (!/^load-\d{2}\.localhost$/.test(host) || !/^[a-z0-9-]{1,220}$/.test(slug) || name.length < 1 || name.length > 200) {
    throw new Error('renameProduct: refusing an unexpected host, slug or name');
  }
  // The name travels base64-encoded (charset [A-Za-z0-9+/=]), so no quote in it can reach the PHP source.
  const encoded = Buffer.from(name, 'utf8').toString('base64');
  const out = loadTinker(
    `$d = Illuminate\\Support\\Facades\\DB::table('store_domains')->where('hostname', '${host}')->first(); ` +
      `app(App\\Domain\\Tenancy\\TenantContext::class)->set($d->tenant_id); ` +
      `$p = App\\Domain\\Catalog\\Models\\Product::query()->where('store_id', $d->store_id)->where('slug', '${slug}')->firstOrFail(); ` +
      `$old = $p->name; $p->name = base64_decode('${encoded}'); $p->save(); echo 'OLD:' . base64_encode($old) . PHP_EOL;`,
  );
  const m = /OLD:([A-Za-z0-9+/=]*)/.exec(out);
  if (!m) throw new Error('renameProduct: no answer from tinker');
  return Buffer.from(m[1]!, 'base64').toString('utf8');
}

/** One fresh browser context per request: no cookies, so nothing per visitor; only the shared cache can answer. */
async function html(browser: Browser, base: string, host: string, path: string): Promise<{ status: number; body: string }> {
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    const res = await page.goto(shopUrl(base, host, path), { waitUntil: 'domcontentloaded' });
    return { status: res?.status() ?? 0, body: await page.content() };
  } finally {
    await ctx.close();
  }
}

async function waitFor(browser: Browser, base: string, host: string, path: string, text: string, timeoutMs: number): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const r = await html(browser, base, host, path);
    if (r.status === 200 && r.body.includes(text)) return Date.now() - started;
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error(`${base} ${host}${path} did not show the published change within ${timeoutMs} ms`);
}

let skipReason: string | null = null;
let shopA: { name: string; slug: string; productName: string };
let shopB: { name: string };

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const problems: string[] = [];
  for (const base of SF) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (!r.ok) problems.push(`${base}/api/health answered ${r.status}`);
    } catch {
      problems.push(`${base} is not reachable`);
    }
  }
  let cfgA: Json = {};
  let cfgB: Json = {};
  let products: Json[] = [];
  try {
    const a = await sfApi(SHOP_A, '/storefront/config');
    const b = await sfApi(SHOP_B, '/storefront/config');
    const p = await sfApi(SHOP_A, '/storefront/products?page=1&per_page=5');
    if (a.status !== 200 || b.status !== 200 || p.status !== 200) problems.push(`load shops not found on ${API} (run load:seed): ${a.status}/${b.status}/${p.status}`);
    cfgA = a.json.data ?? {};
    cfgB = b.json.data ?? {};
    products = (p.json.data as Json[] | undefined) ?? [];
  } catch {
    problems.push(`${API} is not reachable`);
  }
  if (problems.length === 0 && products.length === 0) problems.push(`${SHOP_A} has no active product`);
  if (problems.length > 0) {
    skipReason = `two-storefront load stack not ready: ${problems.join('; ')}`;
    return;
  }
  shopA = { name: String(cfgA.store?.name ?? ''), slug: String(products[0]!.slug), productName: String(products[0]!.name) };
  shopB = { name: String(cfgB.store?.name ?? '') };
  expect(shopA.name, 'load shops need distinct names').not.toBe('');
  expect(shopA.name.includes(shopB.name) || shopB.name.includes(shopA.name), 'shop names must not contain each other').toBe(false);
});

test.beforeEach(() => {
  if (skipReason !== null && process.env.E2E_REQUIRE_LOAD_STACK === '1') throw new Error(skipReason);
  test.skip(skipReason !== null, skipReason ?? '');
});

test('two shops on the same URL never see each other through either storefront', async ({ browser }) => {
  for (const path of ['/', '/search?q=a']) {
    for (const base of SF) {
      // Same URL, two hosts, back to back through the same storefront (and so the same cache).
      for (const [own, other] of [[shopA.name, shopB.name], [shopB.name, shopA.name]] as const) {
        const host = own === shopA.name ? SHOP_A : SHOP_B;
        for (let i = 0; i < 2; i++) {
          const r = await html(browser, base, host, path);
          expect(r.status, `${base} ${host}${path}`).toBe(200);
          expect(r.body, `${base} ${host}${path} shows its own shop`).toContain(escapeHtml(own));
          expect(r.body, `${base} ${host}${path} never shows the other shop`).not.toContain(escapeHtml(other));
        }
      }
    }
  }
});

test('a published change shows on both storefronts, never on the other shop, and stays', async ({ browser }) => {
  test.setTimeout(180_000);
  // The rename fixture needs `docker` on this machine (compose exec, or LOAD_API_CONTAINER). Only this test needs it.
  let fixture: string | null = null;
  try {
    loadTinker("echo 'ok';");
  } catch {
    fixture = `cannot run artisan in the load API container (compose project "${PROJECT}" or LOAD_API_CONTAINER)`;
  }
  if (fixture !== null && process.env.E2E_REQUIRE_LOAD_STACK === '1') throw new Error(fixture);
  test.skip(fixture !== null, fixture ?? '');
  const path = `/products/${shopA.slug}`;
  const marker = `QA9C ${Date.now().toString(36)}`;
  const renamed = `${marker} cache check`;

  // Warm both storefronts on the old content, so a pass can't come from an empty cache.
  for (const base of SF) {
    const r = await html(browser, base, SHOP_A, path);
    expect(r.status).toBe(200);
    expect(r.body).toContain(escapeHtml(shopA.productName));
  }

  const old = renameProduct(SHOP_A, shopA.slug, renamed);
  try {
    expect(old).toBe(shopA.productName);
    for (const base of SF) {
      const ms = await waitFor(browser, base, SHOP_A, path, renamed, PUBLISH_TIMEOUT_MS);
      test.info().annotations.push({ type: 'publish-to-visible', description: `${base}: ${ms} ms` });
    }
    // The old entry must not come back (lost tag marker, a replica's private copy, or a late write of a stale fetch).
    for (let i = 0; i < 4; i++) {
      for (const base of SF) {
        const r = await html(browser, base, SHOP_A, path);
        expect(r.body, `${base} reload ${i + 1}`).toContain(renamed);
        const b = await html(browser, base, SHOP_B, '/search?q=QA9C');
        expect(b.body, `${base}: the other shop never sees the change`).not.toContain(marker);
      }
    }
  } finally {
    renameProduct(SHOP_A, shopA.slug, shopA.productName);
  }
  // Restored on both, so the next run starts clean.
  for (const base of SF) await waitFor(browser, base, SHOP_A, path, escapeHtml(shopA.productName), PUBLISH_TIMEOUT_MS);
});
