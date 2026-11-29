import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { REASON, adminApi, adminLogin, adminUrl, findTenant, reseedSuperAdmin, signInAdminApp, type AdminSession } from '../support/admin';
import { seedStaff, STAFF } from '../support/analytics';
import { apiCall, createTenant, spaContext, urls, xsrfToken, type ThrowawayTenant } from '../support/api';
import { REPORT_TOKEN, backupsFake, clearBackups } from '../support/backups';
import { artisan, healthCheckNow, healthFake } from '../support/observability';

/**
 * PHASE-9B §2, P9B-13, S368–S370, AC 4: every staff role (super admin, billing, support, read-only) reads the backups
 * overview, runs, drills and drill detail and sees no action; a merchant, an anonymous caller and an impersonation
 * session are refused (from the merchant and the admin origin); no non-GET call under /admin/backups exists; and no
 * response carries an endpoint, key, passphrase or token.
 */
test.describe.configure({ mode: 'serial' });

const BILLING = { email: 'e2e-billing9b@storeplix.com', password: 'password', totpSecret: 'MJUWY3DJNZTTSYLBMJUWY3DJNZTTSYLC', role: 'billing' } as const;

const staff: Array<{ role: string; session: AdminSession }> = [];
let merchant: ThrowawayTenant;
let drillId: string;

test.beforeAll(async () => {
  test.setTimeout(240_000);
  reseedSuperAdmin();
  seedStaff(STAFF.support);
  seedStaff(STAFF.readOnly);
  seedStaff(BILLING);
  healthFake('normal', { days: 2 }); // without a health check the page only shows "No health checks yet"
  backupsFake('degraded');
  healthCheckNow();
  staff.push({ role: 'super_admin', session: await adminLogin('admin-super-p9b') });
  staff.push({ role: 'billing', session: await adminLogin('admin-billing-p9b', BILLING) });
  staff.push({ role: 'support', session: await adminLogin('admin-support-p9b', STAFF.support) });
  staff.push({ role: 'read_only', session: await adminLogin('admin-readonly-p9b', STAFF.readOnly) });
  merchant = await createTenant('p9bacc');
  drillId = (await adminApi(staff[0].session, 'GET', '/admin/backups/drills')).json.data[0].id as string;
});

test.afterAll(() => {
  test.setTimeout(120_000);
  merchant?.cleanup();
  clearBackups();
  artisan('health:fake', '--clear');
});

const reads = () => ['/admin/backups', '/admin/backups/runs', '/admin/backups/runs?per_page=100', '/admin/backups/drills', `/admin/backups/drills/${drillId}`];

test('view_system_health: all four staff roles read every backups route', async () => {
  for (const { role, session } of staff) {
    expect(session.user.platform_role ?? session.user.role, JSON.stringify(session.user)).toBe(role);
    for (const path of reads()) {
      const r = await adminApi(session, 'GET', path);
      expect(r.status, `${role} ${path}: ${r.text.slice(0, 200)}`).toBe(200);
    }
  }
});

test('S368: no non-GET call under /admin/backups works, not even for a super admin', async () => {
  const paths = ['', '/runs', '/drills', `/drills/${drillId}`, '/restore', '/drills/start', '/runs/start'].map((p) => `/admin/backups${p}`);
  const total = async () => {
    const [runs, drills] = await Promise.all(['runs', 'drills'].map((x) => adminApi(staff[0].session, 'GET', `/admin/backups/${x}`)));
    return [runs.json.meta.total, drills.json.meta.total];
  };
  const before = await total();
  for (const path of paths) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await adminApi(staff[0].session, method, path, {});
      expect([404, 405], `${method} ${path} → ${r.status} ${r.text.slice(0, 120)}`).toContain(r.status);
    }
  }
  expect(await total()).toEqual(before);
});

/** GETs every read route with the context's own cookies, sent as the SPA on `origin` would. */
async function expectRefused(ctx: APIRequestContext, origin: string, who: string) {
  for (const path of reads()) {
    const r = await ctx.get(`${origin}/api/v1${path}`, { headers: { Accept: 'application/json', Referer: `${origin}/` }, failOnStatusCode: false, maxRedirects: 0 });
    const text = await r.text();
    expect([401, 403], `${who} via ${origin} ${path} → ${r.status()}`).toContain(r.status());
    expect(text).not.toContain('"data"');
  }
}

test('S369: anonymous and merchant sessions are refused', async () => {
  const anonymous = await request.newContext({ storageState: { cookies: [], origins: [] } });
  for (const origin of [urls.api, adminUrl]) await expectRefused(anonymous, origin, 'anonymous');
  await anonymous.dispose();

  for (const path of reads()) expect([401, 403], path).toContain((await apiCall(merchant.session, 'GET', path)).status);
  const ctx = await request.newContext({ storageState: merchant.session.storageState });
  // The session is really signed in, so the refusals below are about its surface and role.
  expect((await ctx.get(`${urls.merchant}/api/v1/auth/me`, { headers: { Accept: 'application/json', Referer: `${urls.merchant}/` } })).status()).toBe(200);
  for (const origin of [urls.merchant, adminUrl]) await expectRefused(ctx, origin, 'merchant');
  await ctx.dispose();
});

test('S369: an impersonation session is refused', async () => {
  const admin = staff[0].session;
  const tenantId = (await findTenant(admin, merchant.email)).id as string;
  const start = await adminApi(admin, 'POST', `/admin/tenants/${tenantId}/impersonations`, { reason: REASON, ticket_ref: 'SP-9202' });
  expect(start.status, start.text).toBe(201);
  const ticket = new URLSearchParams(new URL(start.json.data.url as string).hash.slice(1)).get('ticket');
  const ctx = await spaContext();
  try {
    await ctx.get('/sanctum/csrf-cookie');
    const consumed = await ctx.post('/api/v1/auth/impersonation', { data: { ticket }, headers: { 'X-XSRF-TOKEN': (await xsrfToken(ctx)) ?? '' }, failOnStatusCode: false });
    expect(consumed.ok(), `${consumed.status()} ${await consumed.text()}`).toBe(true);
    expect((await ctx.get('/api/v1/auth/me')).status(), 'the support session is live').toBe(200);
    for (const origin of [urls.merchant, adminUrl]) await expectRefused(ctx, origin, 'impersonation');
    const ended = await ctx.delete('/api/v1/auth/impersonation', { headers: { 'X-XSRF-TOKEN': (await xsrfToken(ctx)) ?? '' }, failOnStatusCode: false });
    expect(ended.ok(), `end: ${ended.status()}`).toBe(true);
  } finally {
    await ctx.dispose();
  }
});

test('S370: responses show the bucket and region but no endpoint, key, passphrase, credential or token', async () => {
  const forbiddenKey = /(endpoint|secret|passphrase|cipher|password|access_?key|credential|token|username|dsn)/i;
  const keys = (v: unknown): string[] =>
    Array.isArray(v) ? v.flatMap(keys) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : [];
  for (const path of reads()) {
    const r = await adminApi(staff[0].session, 'GET', path);
    expect(r.status).toBe(200);
    expect(keys(r.json).filter((k) => forbiddenKey.test(k)), path).toEqual([]);
    // Values: no config secret of this stack, and no URL except the runbook link.
    for (const secret of [REPORT_TOKEN, process.env.METRICS_TOKEN ?? ''].filter(Boolean)) expect(r.text.includes(secret), `${path} contains a token`).toBe(false);
    const text = r.text.replaceAll('\\/', '/').replace(/"runbook_url":"[^"]*"/, '');
    expect(text, path).not.toMatch(/[a-z][a-z0-9+.-]*:\/\//i);
    expect(text, path).not.toMatch(/AKIA[A-Z0-9]{12,}|repo1-|aes-256|PGBACKREST|fake-db-1/);
  }
  const policy = (await adminApi(staff[0].session, 'GET', '/admin/backups')).json.data.policy;
  expect(Object.keys(policy.repository).sort()).toEqual(['bucket', 'region', 'type']);
  if (process.env.BACKUP_REPO_BUCKET) {
    expect(policy.repository).toEqual({ type: 's3', bucket: process.env.BACKUP_REPO_BUCKET, region: process.env.BACKUP_REPO_REGION ?? null });
  }
});

test('UI: all four roles see the card, page and drawer and no action button', async ({ browser }) => {
  test.setTimeout(180_000);
  for (const { role, session } of staff) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await signInAdminApp(context, session);
    await page.goto(`${adminUrl}/integration-health`);
    await page.getByRole('link', { name: /^Backups · Degraded/ }).click({ timeout: 30_000 });
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Backups', level: 1 })).toBeVisible();
    await expect(main.getByRole('table', { name: 'Backup runs' }).getByRole('cell').first()).toBeVisible();
    await expect(main.getByRole('table', { name: 'Restore drills' }).getByRole('cell').first()).toBeVisible();
    // Only the runbook and paging buttons exist; nothing can be submitted.
    const buttons = (await main.getByRole('button').allInnerTexts()).map((t) => t.trim()).filter(Boolean);
    expect([...new Set(buttons)].sort(), role).toEqual(['Load more', 'Read the runbook']);
    await expect(main.locator('form, input, textarea')).toHaveCount(0);
    await page.goto(`${adminUrl}/integration-health/backups?drill=${drillId}`);
    const drawer = page.getByRole('dialog', { name: /^Restore drill/ });
    await expect(drawer).toContainText('11/12 passed', { timeout: 20_000 });
    for (const button of await drawer.getByRole('button').all()) await expect(button, role).toHaveAccessibleName('Close');
    await context.close();
  }
});

test('signed out: the backups page sends you to sign in', async ({ page }) => {
  await page.goto(`${adminUrl}/integration-health/backups`);
  await expect(page).toHaveURL(/\/login|\/sign-in/, { timeout: 20_000 });
});
