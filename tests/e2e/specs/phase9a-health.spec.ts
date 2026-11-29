import { expect, test, type Page } from '@playwright/test';
import { adminApi, adminLogin, adminUrl, reseedSuperAdmin, signInAdminApp, type AdminSession } from '../support/admin';
import { watchConsole } from '../support/roles';
import { ageChecks, artisan, forgetChecks, healthCheckNow, healthFake, shot } from '../support/observability';

/**
 * PHASE-9A §9, §14.1 QA `phase9a-health` (P9A-18–P9A-23, AC 5, AC 7) on `php artisan health:fake` data:
 *  - degraded: sidebar status line "Production · 1 degraded" (warning dot) → Integration health → status banner, Pathao
 *    card degraded with its note, queue rows (tracking red / notifications amber, "1 over 5 min"), alert rules (Queue
 *    wait firing · tracking, Database CPU "No data"), range tabs drive `?range=` and the overview request, nav badge =
 *    open incidents, dashboard card rows (non-operational first) linking to the page;
 *  - normal: "all systems normal", no banner; outage: "n down" + Outage banner;
 *  - stale (checks > 3 min old): "status unknown", the delayed-data banner; no checks yet; overview 500 → error state.
 * Screenshots at 1440 and 1024 px in test-results/phase9a/{width}/ (compared with Figma 2149:10653, 2154:11198).
 */
test.describe.configure({ mode: 'serial' });

let admin: AdminSession;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  reseedSuperAdmin();
  admin = await adminLogin('admin-super-p9a-health');
});

test.afterAll(() => {
  // Leave the stack in the documented demo state (degraded, fresh).
  healthFake('degraded');
});

async function openApp(page: Page, path = '/') {
  await signInAdminApp(page.context(), admin);
  await page.goto(`${adminUrl}${path}`);
}

const statusLine = (page: Page) => page.getByRole('complementary', { name: 'Platform navigation' }).getByRole('link', { name: /^Production · / });

test('degraded: status line → page → banner, Pathao card, queues, alert rules; badge and dashboard card', async ({ page }) => {
  test.setTimeout(120_000);
  const con = watchConsole(page);
  healthFake('degraded');
  healthCheckNow();
  const summary = (await adminApi(admin, 'GET', '/admin/health/summary')).json.data;
  expect(summary.overall_status).toBe('degraded');
  expect(summary.counts.degraded).toBe(1);
  expect(summary.stale).toBe(false);

  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page, '/');
  // Sidebar status line + dot (2154:11498).
  await expect(statusLine(page)).toHaveText('Production · 1 degraded', { timeout: 20_000 });
  await expect(page.getByTestId('health-dot')).toHaveClass(/bg-warning/);
  // Nav badge = open incidents.
  const nav = page.getByRole('complementary', { name: 'Platform navigation' }).getByRole('link', { name: /^Integration health/ });
  await expect(nav).toContainText(String(summary.open_incidents_count));

  // Dashboard card (2154:11511): non-operational first, ≤ 6 rows, links to the page.
  const card = page.getByRole('link', { name: 'Integration health · last 24 h' });
  await expect(card).toBeVisible();
  const rows = card.getByRole('list', { name: 'Integration health' }).getByRole('listitem');
  await expect(rows).toHaveCount(6);
  await expect(rows.first()).toHaveAttribute('data-status', 'degraded');
  await expect(rows.first()).toContainText('Pathao');
  await expect(rows.first()).toContainText(/p95/);
  await expect(rows.nth(1)).toContainText('API');
  await shot(page, 'dashboard-degraded');
  await card.click();
  await expect(page).toHaveURL(/\/integration-health$/);
  await page.goto(`${adminUrl}/`);
  await statusLine(page).click();
  await expect(page).toHaveURL(/\/integration-health$/);

  // Page header + status banner (2149:10676).
  await expect(page.getByRole('heading', { name: 'Integration health', level: 1 })).toBeVisible();
  const banner = page.getByRole('region', { name: 'Platform status' });
  await expect(banner).toContainText('Partially degraded · Pathao');
  await expect(banner).toContainText('Pathao: p95');
  await expect(banner).toContainText('1 degraded');
  await expect(banner).toContainText('0 down');
  await expect(banner.getByRole('link', { name: 'View incident' })).toBeVisible();

  // Groups in Figma order; Gotenberg hidden (driver is not gotenberg); Backups only with BACKUPS_MONITORED=true (9b, P9B-10).
  const groups = ['Platform services', 'Couriers', 'Payment gateways', 'Messaging, feeds & services'];
  for (const g of groups) await expect(page.getByRole('region', { name: g })).toBeVisible();
  await expect(page.getByRole('article', { name: 'Gotenberg' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Platform services' }).getByRole('article')).toHaveCount(process.env.BACKUPS_MONITORED === 'true' ? 8 : 7);
  await expect(page.getByRole('region', { name: 'Couriers' }).getByRole('article')).toHaveCount(3);
  await expect(page.getByRole('region', { name: 'Payment gateways' }).getByRole('article')).toHaveCount(3);
  await expect(page.getByRole('region', { name: 'Messaging, feeds & services' }).getByRole('article')).toHaveCount(6);

  const pathao = page.getByRole('article', { name: 'Pathao' });
  await expect(pathao).toHaveAttribute('data-status', 'degraded');
  await expect(pathao).toContainText('Degraded');
  await expect(pathao).toContainText('Pathao courier API');
  await expect(pathao).toContainText('uptime · 24 h');
  await expect(pathao).toContainText('p95 · 1 h');
  await expect(pathao).toContainText('Merchants connected');
  await expect(page.getByRole('article', { name: 'Steadfast' })).toHaveAttribute('data-status', 'operational');

  // Queue workers: 15 rows in QUEUE_NAMES order, tracking over threshold (red), notifications amber.
  const queues = page.getByRole('table', { name: 'Queue workers' });
  await expect(queues.locator('tbody tr')).toHaveCount(15);
  await expect(queues.locator('tbody tr').first()).toContainText('default');
  await expect(queues.locator('tr[data-state="over_threshold"]')).toContainText('tracking');
  await expect(queues.locator('tr[data-state="over_threshold"] td').last()).toHaveClass(/text-danger/);
  await expect(queues.locator('tr[data-state="warn"]')).toContainText('notifications');
  await expect(queues.locator('tr[data-state="warn"] td').last()).toHaveClass(/text-warning/);
  const qcard = page.getByRole('region', { name: 'Queues & alerts' });
  await expect(qcard).toContainText('1 over 5 min');
  await expect(qcard).toContainText(/Failed jobs · 24 h: \d+/);

  // Alert rules (2150:10861): ten (seven from 9a + three backup rules from 9b), Queue wait firing on tracking, Database CPU "No data", the rest OK.
  const rules = page.getByRole('list', { name: 'Alert rules' }).getByRole('listitem');
  await expect(rules).toHaveCount(10);
  await expect(rules.filter({ hasText: 'Queue wait' })).toContainText('Firing · tracking');
  await expect(rules.filter({ hasText: 'Database CPU' })).toContainText('No data');
  await expect(rules.filter({ hasText: 'API 5xx rate' })).toContainText('OK');
  // Sentry / Grafana links hidden while their URLs are not configured.
  await expect(page.getByRole('link', { name: /Open Sentry|Open Grafana/ })).toHaveCount(0);

  // Recent incidents + stats.
  await expect(page.getByRole('list', { name: 'Recent incidents' }).getByRole('listitem').first()).toBeVisible();
  await expect(page.getByText('Platform uptime · 30 d')).toBeVisible();

  await shot(page, 'health-degraded');
  await page.setViewportSize({ width: 1024, height: 900 });
  await shot(page, 'health-degraded');
  const [scroll, inner] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(scroll, 'no horizontal page scroll at 1024').toBeLessThanOrEqual(inner + 1);

  // Banner → View incident opens the linked incident.
  await banner.getByRole('link', { name: 'View incident' }).click();
  await expect(page).toHaveURL(new RegExp(`/integration-health/incidents/${summary.linked_incident_id}$`));
  await expect(page.getByRole('list', { name: 'Timeline' })).toBeVisible();

  expect(con.errors, con.errors.join('\n')).toEqual([]);
});

test('range tabs: 7 days and 30 days drive ?range and the overview request', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  healthCheckNow();
  await openApp(page, '/integration-health');
  const tabs = page.getByRole('tablist', { name: 'Range' });
  await expect(tabs.getByRole('tab', { name: 'Last 24 h' })).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
  await expect(page.getByRole('article', { name: 'API', exact: true })).toContainText('uptime · 24 h');
  for (const [label, range, short] of [
    ['7 days', '7d', '7 d'],
    ['30 days', '30d', '30 d'],
  ] as const) {
    const req = page.waitForRequest((r) => r.url().includes(`/api/v1/admin/health?range=${range}`));
    await tabs.getByRole('tab', { name: label }).click();
    await req;
    await expect(page).toHaveURL(new RegExp(`range=${range}`));
    await expect(page.getByRole('article', { name: 'API', exact: true })).toContainText(`uptime · ${short}`);
  }
  // API shape per range (§5.5): 24 sparkline points per card.
  for (const range of ['24h', '7d', '30d']) {
    const o = await adminApi(admin, 'GET', `/admin/health?range=${range}`);
    expect(o.status).toBe(200);
    expect(o.json.data.range).toBe(range);
    for (const g of o.json.data.groups) for (const c of g.components) expect(c.sparkline).toHaveLength(24);
  }
  const bad = await adminApi(admin, 'GET', '/admin/health?range=1y');
  expect([bad.status, bad.json.error?.code]).toEqual([422, 'validation_failed']);
  await tabs.getByRole('tab', { name: 'Last 24 h' }).click();
  await expect(page).not.toHaveURL(/range=/);
});

test('P9A-QA-1: health:fake degraded → --clear → normal shows "all systems normal"', async () => {
  // Regression: --clear used to keep the provider minute windows, so Pathao stayed degraded for up to 2 h.
  test.setTimeout(120_000); // two health:fake runs + a --clear
  healthFake('degraded', { days: 2 });
  artisan('health:fake', '--clear');
  healthFake('normal', { reset: false, days: 2 });
  healthCheckNow();
  const s = (await adminApi(admin, 'GET', '/admin/health/summary')).json.data;
  expect(s.overall_status, JSON.stringify(s.worst)).toBe('operational');
});

test('normal: "all systems normal", success dot, no status banner', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  healthFake('normal', { days: 2 });
  healthCheckNow();
  await openApp(page, '/integration-health');
  await expect(statusLine(page)).toHaveText('Production · all systems normal', { timeout: 20_000 });
  await expect(page.getByTestId('health-dot')).toHaveClass(/bg-success/);
  await expect(page.getByRole('article', { name: 'Pathao' })).toHaveAttribute('data-status', 'operational');
  await expect(page.getByRole('region', { name: 'Platform status' })).toHaveCount(0);
  await expect(page.getByRole('list', { name: 'Alert rules' }).getByRole('listitem').filter({ hasText: 'Queue wait' })).toContainText('OK');
  await shot(page, 'health-normal');
  await page.goto(`${adminUrl}/`);
  const card = page.getByRole('link', { name: 'Integration health · last 24 h' });
  await expect(card.getByRole('listitem').first()).toHaveAttribute('data-status', 'operational');
  await shot(page, 'dashboard-normal');
});

test('outage: "n down", danger dot, Outage banner', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  healthFake('outage', { days: 2 });
  healthCheckNow();
  const s = (await adminApi(admin, 'GET', '/admin/health/summary')).json.data;
  expect(s.overall_status).toBe('down');
  expect(s.counts.down).toBeGreaterThan(0);
  await openApp(page, '/integration-health');
  await expect(statusLine(page)).toHaveText(`Production · ${s.counts.down} down`, { timeout: 20_000 });
  await expect(page.getByTestId('health-dot')).toHaveClass(/bg-danger/);
  const banner = page.getByRole('region', { name: 'Platform status' });
  await expect(banner).toContainText('Outage ·');
  await expect(banner).toContainText(`${s.counts.down} down`);
  await expect(page.locator('article[data-status="down"]').first()).toBeVisible();
  await shot(page, 'health-outage');
});

test('stale: checks older than 3 min → "status unknown" and the delayed-data banner', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  healthFake('degraded', { days: 2 });
  ageChecks(240);
  const s = (await adminApi(admin, 'GET', '/admin/health/summary')).json.data;
  expect([s.stale, s.overall_status]).toEqual([true, 'unknown']);
  await openApp(page, '/integration-health');
  await expect(statusLine(page)).toHaveText('Production · status unknown', { timeout: 20_000 });
  await expect(page.getByTestId('health-dot')).toHaveClass(/bg-text-muted/);
  await expect(page.getByRole('alert').filter({ hasText: 'Health data is delayed' })).toBeVisible();
  await shot(page, 'health-stale');
  // 2:59 is still fresh.
  ageChecks(170);
  expect((await adminApi(admin, 'GET', '/admin/health/summary')).json.data.stale).toBe(false);
});

test('no checks yet, and an overview error shows "Couldn’t load health data" + Try again', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  forgetChecks();
  await openApp(page, '/integration-health');
  await expect(page.getByText('No health checks yet')).toBeVisible({ timeout: 20_000 });
  await shot(page, 'health-no-checks');

  healthCheckNow();
  let fail = true;
  await page.route('**/api/v1/admin/health?*', (route) =>
    fail ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"server_error","message":"x"}}' }) : route.fallback(),
  );
  await page.goto(`${adminUrl}/integration-health?range=7d`);
  await expect(page.getByRole('alert').filter({ hasText: 'Couldn’t load health data' })).toBeVisible({ timeout: 30_000 });
  await shot(page, 'health-error');
  fail = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('region', { name: 'Platform services' })).toBeVisible();
});

test('1024 px: incidents list and an incident detail (cards 2-up, tables scroll in their card)', async ({ page }) => {
  healthFake('degraded', { days: 2 });
  healthCheckNow();
  const s = (await adminApi(admin, 'GET', '/admin/health/summary')).json.data;
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await openApp(page, '/integration-health/incidents');
    await expect(page.getByRole('table', { name: 'Incidents' }).getByRole('row').filter({ hasText: /INC-\d{4}/ }).first()).toBeVisible({ timeout: 20_000 });
    await shot(page, 'incidents-list-demo');
    await page.goto(`${adminUrl}/integration-health/incidents/${s.linked_incident_id}`);
    await expect(page.getByRole('list', { name: 'Timeline' })).toBeVisible({ timeout: 20_000 });
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await shot(page, 'incident-detail-demo');
    const [scroll, inner] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    expect(scroll, `no horizontal page scroll at ${width}`).toBeLessThanOrEqual(inner + 1);
  }
});
