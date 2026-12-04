// Phase 9d (PHASE-9D-CONTRACT §2.2, §8; S389): CI `csp-spa`. The BUILT merchant and super-admin SPAs, served by nginx
// with the production snippet in `enforce` mode, opened in Chromium: sign-in, then the main routes (merchant incl. the
// theme editor, so a chunking regression that builds a Zod schema before the jitless config would show as an
// `unsafe-eval` violation). The run fails on any `securitypolicyviolation` event or CSP console refusal, when sign-in
// does not get past /login (the fixtures below no longer match the SPA), or when the document lacks the enforced policy.
//
// No API runs: Playwright answers /api/v1/* from the minimal fixtures below (shapes from packages/types; based on WEB's
// sp9d smoke) and everything else with a 404 envelope, so screens show their empty/error states. csp-reports requests
// are counted as violations too. Signed-in data screens are covered by QA's Playwright runs on the full stack.
//
// Env: MERCHANT_URL, ADMIN_URL (e.g. http://app.localhost:18080 — *.localhost resolves to loopback in Chromium),
//      PLAYWRIGHT_FROM (directory whose node_modules has @playwright/test, default tests/e2e),
//      CSP_SPA_REPORT (JSON summary path, default csp-spa-report.json).
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const from = path.resolve(process.env.PLAYWRIGHT_FROM ?? path.join(repo, 'tests/e2e'));
const { chromium } = createRequire(path.join(from, 'package.json'))('@playwright/test');

// ---------------------------------------------------------------------------------------------------- fixtures
const future = new Date(Date.now() + 7 * 864e5).toISOString();
const merchantPerms = ['orders.view', 'orders.process', 'orders.refund', 'pos.sell', 'fraud.manage', 'shipments.manage',
  'shipments.cancel', 'products.edit', 'products.delete', 'inventory.adjust', 'purchasing.manage', 'customers.view',
  'customers.edit', 'customers.delete', 'inbox.manage', 'costs.view', 'reports.view', 'expenses.manage', 'data.export',
  'data.import', 'marketing.manage', 'settings.manage', 'integrations.manage', 'domains.manage', 'developers.manage',
  'support.manage', 'staff.manage', 'audit.view', 'billing.view', 'billing.manage'];
const merchantUser = {
  id: 'U1', name: 'CSP Smoke', email: 'csp@example.test', phone: '8801700000000',
  phone_verified_at: '2026-11-01T00:00:00Z', password_changed_at: null, created_at: '',
  tenants: [{ id: 'T1', name: 'CSP Shop', role: 'owner', role_id: 'R_OWNER', role_name: 'Owner', permissions: merchantPerms }],
};
const store = {
  id: 'S1', tenant_id: 'T1', name: 'CSP Shop', slug: 'csp-shop', status: 'active', country: 'BD', currency: 'BDT',
  business_categories: ['fashion'], name_bn: null, timezone: 'Asia/Dhaka', primary_domain: 'csp-shop.storeplix.test',
  created_at: '',
};
const themeDefaults = JSON.parse(readFileSync(path.join(repo, 'packages/themes/modern-commerce/defaults.json'), 'utf8'));
const theme = {
  id: 'TH1', code: 'modern-commerce', name: 'Gallery', version: '1.0.0', is_active: true, draft_revision: 1,
  published_revision: 1, has_unpublished_changes: false, draft_updated_at: '2026-11-01T00:00:00Z',
  draft_updated_by: null, published_at: null, published_by: null, applied_at: null,
};
const adminPerms = ['view_merchants', 'impersonate', 'manage_billing', 'manage_domains', 'suspend', 'manage_team',
  'view_analytics', 'manage_settings', 'manage_help_content', 'manage_support', 'view_system_health', 'manage_incidents'];
const adminSession = {
  user: { id: 'U1', name: 'CSP Smoke', email: 'staff@example.test', platform_role: 'super_admin', permissions: adminPerms,
    totp_enrolled: true, recovery_codes_left: 10 },
  session_expires_at: future, idle_expires_at: future, environment: 'production',
  security: { staff_two_factor_required: true },
};
const unauthenticated = { status: 401, body: { error: { code: 'unauthenticated', message: 'Unauthenticated.' } } };
const ok = (data) => ({ status: 200, body: { data } });

function answer(app, state, method, p) {
  if (p === '/health') return ok({ status: 'ok', version: '1', time: new Date().toISOString() });
  if (app === 'merchant') {
    if (method === 'POST' && p === '/auth/login') { state.signedIn = true; return ok({ user: merchantUser, expires_at: future }); }
    if (p === '/auth/me') return state.signedIn ? ok(merchantUser) : unauthenticated;
    if (p === '/stores') return ok([store]);
    if (p === '/stores/S1/themes') return ok([theme]);
    if (p === '/stores/S1/themes/modern-commerce') {
      return ok({ ...theme, draft_config: themeDefaults, published_config: themeDefaults, media: {} });
    }
  } else {
    if (method === 'POST' && /^\/admin\/auth\/(login|two-factor.*)$/.test(p)) {
      state.signedIn = true;
      return ok({ ...adminSession, step: 'signed_in' });
    }
    if (p === '/admin/auth/me') return state.signedIn ? ok(adminSession) : unauthenticated;
  }
  return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
}

const apps = [
  {
    app: 'merchant',
    base: process.env.MERCHANT_URL ?? 'http://app.localhost:18080',
    signIn: async (page) => {
      await page.getByLabel('Email').fill('csp@example.test');
      await page.getByLabel('Password', { exact: true }).fill('password');
      await page.getByRole('button', { name: 'Sign in' }).click();
    },
    routes: ['/', '/orders', '/products', '/products/new', '/customers', '/online-store', '/online-store/editor', '/pos',
      '/reports/sales', '/settings/store', '/marketing/coupons/new', '/inbox', '/settings/plan'],
  },
  {
    app: 'admin',
    base: process.env.ADMIN_URL ?? 'http://admin.localhost:18080',
    signIn: async (page) => {
      await page.getByLabel(/email/i).first().fill('staff@example.test');
      await page.locator('input[type=password]').first().fill('password');
      await page.getByRole('button', { name: 'Continue' }).click();
    },
    routes: ['/', '/merchants', '/billing', '/domains', '/support', '/help-articles/new', '/integration-health',
      '/audit-log', '/team', '/settings'],
  },
];

// ---------------------------------------------------------------------------------------------------------- run
const browser = await chromium.launch();
const results = [];
let failed = false;

for (const { app, base, signIn, routes } of apps) {
  const state = { signedIn: false };
  const page = await browser.newPage();
  const violations = [];
  const consoleCsp = [];
  const pageErrors = [];
  const problems = [];
  const visited = [];
  await page.exposeFunction('__cspViolation', (v) => violations.push(v));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => window.__cspViolation({
      directive: e.effectiveDirective, blocked: e.blockedURI, disposition: e.disposition, source: e.sourceFile,
      line: e.lineNumber, sample: e.sample, page: location.pathname,
    }));
  });
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to|unsafe-eval/i.test(m.text())) {
      consoleCsp.push(`${new URL(page.url()).pathname}: ${m.text().slice(0, 300)}`);
    }
  });
  page.on('pageerror', (e) => pageErrors.push(`${new URL(page.url()).pathname}: ${String(e.message).slice(0, 300)}`));
  await page.route('**/sanctum/csrf-cookie', (r) => r.fulfill({ status: 204, body: '' }));
  await page.route('**/api/v1/**', async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname.startsWith('/api/v1/csp-reports')) {
      violations.push({ report_request: u.pathname + u.search });
      return r.fulfill({ status: 204, body: '' });
    }
    const a = answer(app, state, r.request().method(), u.pathname.replace('/api/v1', ''));
    return r.fulfill({ status: a.status, contentType: 'application/json', body: JSON.stringify(a.body) });
  });

  const checkDocument = (response, label) => {
    const csp = response?.headers()['content-security-policy'] ?? null;
    if (response?.status() !== 200) problems.push(`${label}: status ${response?.status()}`);
    if (!csp || !csp.includes("script-src 'self';") || csp.includes('unsafe-eval')) {
      problems.push(`${label}: document CSP is not the enforced production policy: ${csp}`);
    }
  };

  try {
    checkDocument(await page.goto(`${base}/login`, { waitUntil: 'networkidle', timeout: 30_000 }), '/login');
    visited.push('/login');
    await signIn(page);
    await page.waitForTimeout(1500);
    const after = new URL(page.url()).pathname;
    visited.push(`after sign-in: ${after}`);
    if (after === '/login' || !state.signedIn) {
      problems.push('sign-in did not get past /login (update the fixtures in csp-spa-smoke.mjs)');
    }
    for (const route of routes) {
      // Client-side navigation keeps the in-memory session, like a user clicking through the app.
      await page.evaluate((to) => { history.pushState({}, '', to); dispatchEvent(new PopStateEvent('popstate')); }, route);
      await page.waitForTimeout(route.includes('editor') ? 3000 : 1200);
      const h1 = await page.locator('h1').first().textContent({ timeout: 500 }).catch(() => null);
      visited.push(`${route} [h1: ${h1?.trim() ?? '-'}]`);
    }
    // One fresh document on a deep route, too.
    checkDocument(await page.goto(`${base}${routes[1]}`, { waitUntil: 'networkidle', timeout: 30_000 }), `${routes[1]} (reload)`);
    await page.waitForTimeout(1000);
    visited.push(`${routes[1]} (reload)`);
  } catch (err) {
    problems.push(`navigation: ${String(err).split('\n')[0]}`);
  }
  if (violations.length) problems.push(`${violations.length} CSP violation(s)`);
  if (consoleCsp.length) problems.push(`${consoleCsp.length} CSP console message(s)`);
  failed ||= problems.length > 0;
  results.push({ app, visited, violations, console: consoleCsp, page_errors: pageErrors, problems });

  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${app}: ${visited.length} step(s)`);
  for (const v of visited) console.log(`       ${v}`);
  for (const p of problems) console.log(`  !!   ${p}`);
  for (const v of violations) console.log(`       violation ${JSON.stringify(v)}`);
  for (const c of consoleCsp) console.log(`       console ${c}`);
  await page.close();
}
await browser.close();

writeFileSync(process.env.CSP_SPA_REPORT ?? 'csp-spa-report.json', JSON.stringify({ failed, results }, null, 2));
process.exit(failed ? 1 : 0);
