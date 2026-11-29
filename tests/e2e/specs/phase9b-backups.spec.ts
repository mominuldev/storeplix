import { expect, test, type Page } from '@playwright/test';
import { adminApi, adminLogin, adminUrl, reseedSuperAdmin, signInAdminApp, type AdminSession } from '../support/admin';
import { pageOverflow, watchConsole } from '../support/roles';
import { artisan, healthCheckNow, healthFake } from '../support/observability';
import { backupsFake, breakOne, cleanupBackupIncidents, clearBackups, evaluateAlerts, forgetBackupsCache, removeDrills, resetAdminHealthLimiter, shot, silenceBackupHost } from '../support/backups';

/**
 * PHASE-9B §5–§7, §10, §14.1 QA `phase9b-backups` (P9B-9 – P9B-12, P9B-17, P9B-23, AC 3, AC 4) on `backups:fake` with
 * every other component held operational (`health:fake --scenario=normal --hold`), so the sidebar status is the
 * backups status. Screenshots (1440 + 1024) in test-results/phase9b/{width}/, compared with Figma section 2157:11252.
 * The incident rule is one open incident per rule + component (P9A-24): `down` breaks two rules, so it opens two.
 */
test.describe.configure({ mode: 'serial' });

type Incident = { id: string; reference: string; title: string; severity: string };

const PAGE = '/integration-health/backups';
let admin: AdminSession;

test.beforeAll(async () => {
  test.setTimeout(240_000);
  reseedSuperAdmin();
  admin = await adminLogin('admin-super-p9b-backups');
  clearBackups();
  healthFake('normal', { days: 2 });
});

test.beforeEach(async ({ page }) => {
  test.setTimeout(150_000); // each test seeds with several artisan calls
  resetAdminHealthLimiter(admin.user.id as string);
  await page.setViewportSize({ width: 1440, height: 900 });
});

test.afterAll(() => {
  test.setTimeout(120_000);
  clearBackups();
  artisan('health:fake', '--clear');
});

async function openApp(page: Page, path: string) {
  await signInAdminApp(page.context(), admin);
  await page.goto(`${adminUrl}${path}`);
}

async function overview() {
  forgetBackupsCache();
  const r = await adminApi(admin, 'GET', '/admin/backups');
  expect(r.status, r.text).toBe(200);
  return r.json.data as { summary: Record<string, any>; alert_rules: Array<{ key: string; state: string }>; open_incidents: Incident[]; runbook_url: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function shotBoth(page: Page, name: string, area: 'full' | 'viewport' = 'full') {
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await shot(page, name, area);
    expect(await pageOverflow(page), `${name} at ${width} px`).toBeNull();
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

const card = (page: Page) => page.getByRole('article', { name: 'Backups', exact: true });
const heading = (page: Page) => page.getByRole('heading', { name: 'Backups', level: 1 });
const reasons = (page: Page) => page.getByRole('region', { name: 'Backup status reasons' });
const tile = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const statusLine = (page: Page) => page.getByRole('complementary', { name: 'Platform navigation' }).getByRole('link', { name: /^Production · / });
const ruleRow = (page: Page, name: string) =>
  page.getByRole('list', { name: 'Alert rules' }).getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });

test('degraded: Integration health card → page: reasons, tiles, notice, policy, runs (Load more), drills (RESULT last)', async ({ page }) => {
  const con = watchConsole(page);
  backupsFake('degraded');
  healthCheckNow();
  await openApp(page, '/integration-health');

  const group = page.getByRole('region', { name: 'Platform services' });
  await expect(card(page)).toHaveAttribute('data-status', 'degraded', { timeout: 30_000 });
  await expect(group.getByRole('article').last()).toHaveAttribute('aria-label', 'Backups');
  await expect(group).toContainText('services · app, data, storage and backups');
  await expect(statusLine(page)).toHaveText('Production · 1 degraded');
  const c = card(page);
  await expect(c).toContainText('Base backups · WAL · PITR');
  await expect(c).toContainText(/14\.[78] d\s*PITR window/);
  await expect(c).toContainText('Degraded');
  await expect(c).toContainText(/Last base backup\s*5 h 1\d min ago/);
  await expect(c).toContainText(/WAL archive lag\s*\d+ s/);
  await expect(c).toContainText(/Last restore drill\s*12 d( \d+ h)? ago · failed/);
  await expect(c).toContainText('Last backup failed');
  await expect(c).toContainText('View backups');
  // Alert rules on the same page: the drill rule fires, the other two are OK.
  await expect(ruleRow(page, 'Restore drill')).toContainText('Firing · Backups');
  await expect(ruleRow(page, 'Base backup age')).toContainText('OK');
  await expect(ruleRow(page, 'WAL archiving')).toContainText('OK');
  await shotBoth(page, 'health-card-degraded');

  await c.click();
  await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
  await expect(heading(page)).toBeVisible();
  await expect(heading(page).locator('..')).toContainText('Degraded');
  await expect(page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Integration health' })).toHaveAttribute('href', '/integration-health');
  await expect(reasons(page).getByRole('listitem')).toHaveText(['Last backup failed', 'Restore drill overdue (41 days)', 'Last restore drill failed']);
  await expect(page.getByRole('alert')).toHaveCount(0); // fresh: no stale banner

  await expect(tile(page, 'Recoverable window')).toContainText(/14\.[78] d/);
  await expect(tile(page, 'Recoverable window')).toContainText(/ → .*\(Asia\/Dhaka\)/);
  // The fake full finished 3 d 5 h minus 12 s before the seed's minute: "4 h" in the first 12 s of it, then "5 h".
  await expect(tile(page, 'Last full backup')).toContainText(/3 d [45] h ago.* · 14 min · 1\.4 GB/);
  await expect(tile(page, 'Last differential')).toContainText(/5 h 1\d min ago.* · 3 min · 40\.0 MB/);
  await expect(tile(page, 'WAL archive')).toContainText(/([45]\d s|1 min) ago/); // archived 40 s before the read
  await expect(tile(page, 'WAL archive')).toContainText(/Lag \d+ s · 0 failures · 24 h/);
  await expect(tile(page, 'Repository size')).toContainText(/8\.6 GB\s*3 full · 15 differential · WAL 2\.0 GB · encrypted/);
  await expect(tile(page, 'Last restore drill')).toContainText(/37 min.* · 1 h target · Failed 11\/12 · overdue \(41 days\)/);

  await expect(page.getByText('Restores never start from here')).toBeVisible();
  const policy = page.getByLabel('Backup policy', { exact: true });
  for (const text of [
    'Weekly · Sunday 02:00', 'Daily 02:00 except Sunday', 'Continuous · archive_timeout 30 s', 'Asia/Dhaka', '14 days', 'On · repository key', 'Never shown here',
    '≤ 5 min', '< 1 h', 'Monthly · overdue after 35 days', 'Every 15 min from the backup host',
  ]) {
    await expect(policy.getByText(text, { exact: true })).toBeVisible();
  }

  const runs = page.getByRole('region', { name: 'Backup runs' });
  const runRows = runs.getByRole('table', { name: 'Backup runs' }).getByRole('row').filter({ has: page.getByRole('cell') });
  await expect(runs.getByRole('columnheader')).toHaveText(['Kind', 'Started', 'Duration', 'Size', 'Status']);
  await expect(runRows).toHaveCount(25);
  const failed = runRows.filter({ hasText: 'Failed' });
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText('Differential');
  await expect(failed).toContainText('WAL segment 00000001000000A3000000B9 was not archived');
  const total = (await adminApi(admin, 'GET', '/admin/backups/runs')).json.meta.total as number;
  expect(total).toBeGreaterThan(50);
  await expect(runs).toContainText(`Showing 25 of ${total}`);
  const full = page.waitForResponse((r) => r.url().includes('/api/v1/admin/backups/runs') && r.url().includes('cursor='));
  await runs.getByRole('button', { name: 'Load more' }).click();
  expect((await full).status()).toBe(200);
  await expect(runRows).toHaveCount(50);
  await expect(runs).toContainText(`Showing 50 of ${total}`);
  await runs.getByLabel('Kind').selectOption('expire');
  await expect(page).toHaveURL(/kind=expire/);
  await expect(runRows).toHaveCount(5);
  await expect(runRows.first()).toContainText('Expired backups older than 14 days');
  await expect(runRows.first()).toContainText('−1.2 GB');
  await expect(runs.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  await runs.getByLabel('Status').selectOption('failed');
  await expect(runs.getByText('No runs match these filters')).toBeVisible();
  await runs.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
  await expect(runRows.first()).toBeVisible();

  const drills = page.getByRole('region', { name: 'Restore drills' });
  await expect(drills.getByRole('columnheader')).toHaveText(['Started', 'Target time', 'Duration', 'Checks', 'Run by', 'Result']);
  const drillRows = drills.getByRole('table', { name: 'Restore drills' }).getByRole('row').filter({ has: page.getByRole('cell') });
  await expect(drillRows).toHaveCount(3);
  await expect(drillRows.first()).toContainText(/DRILL-\d{4} · scratch host drill-vm-1/);
  await expect(drillRows.first()).toContainText('11/12');
  for (const [i, result] of ['Failed', 'Passed', 'Passed'].entries()) await expect(drillRows.nth(i).getByRole('cell').last()).toContainText(result);
  await expect(drills).toContainText('Showing 3 of 3');
  await shotBoth(page, 'backups-degraded');
  expect(con.errors, con.errors.join('\n')).toEqual([]);
  expect(con.network, con.network.join('\n')).toEqual([]);
});

test('drill drawer: the failed variant from its row, ?drill= opened directly and after a reload, the passed variant, an unknown id', async ({ page }) => {
  const con = watchConsole(page);
  backupsFake('degraded');
  const list = (await adminApi(admin, 'GET', '/admin/backups/drills')).json.data as Array<{ id: string; reference: string; result: string }>;
  expect(list.map((d) => d.result)).toEqual(['failed', 'passed', 'passed']);
  const [failed, passed] = list;

  await openApp(page, PAGE);
  await page.getByRole('table', { name: 'Restore drills' }).getByText(new RegExp(`^${failed.reference}`)).click();
  await expect(page).toHaveURL(new RegExp(`drill=${failed.id}`));
  const drawer = page.getByRole('dialog', { name: /^Restore drill/ });
  const expectFailedDrawer = async () => {
    await expect(drawer).toContainText(`${failed.reference} · run by Rahim Uddin · scratch host drill-vm-1`, { timeout: 20_000 });
    await expect(drawer.getByRole('heading', { name: /^Restore drill · \d{1,2} \w+ \d{4}/ })).toContainText('Failed');
    await expect(drawer.getByRole('region', { name: 'Drill', exact: true })).toContainText(/Restored from\s*\d{8}-200001F · full \+ WAL/);
    const durations = drawer.getByRole('region', { name: 'Durations' });
    await expect(durations).toContainText(/Restore\s*23 min\s*WAL replay\s*5 min\s*Verification\s*1 min\s*Total\s*37 min · target under 1 h/);
    const checks = drawer.getByRole('region', { name: 'Checks' });
    await expect(checks).toContainText('Checks · 11/12 passed · 1 failed');
    await expect(checks.getByRole('listitem')).toHaveCount(12);
    await expect(checks.locator('li[data-passed="false"]')).toHaveText('Row counts sane · orders 12% below source at target time');
    await expect(checks.locator('li[data-passed="false"]')).toHaveClass(/text-danger/);
    await expect(drawer.getByRole('region', { name: 'Notes' })).toContainText('Fake drill: one check failed');
    await expect(drawer).toContainText('Report from infrastructure/backup/restore-drill.sh');
    await expect(drawer).toContainText(`Drill report · ${failed.reference}`);
  };
  await expectFailedDrawer();
  await shotBoth(page, 'drill-drawer-failed', 'viewport');
  expect(Math.round((await drawer.boundingBox())?.width ?? 0)).toBe(520);
  expect((await drawer.getByRole('button').allInnerTexts()).filter((t) => t.trim()).map((t) => t.trim())).toEqual(['Close']);

  await page.reload();
  await expectFailedDrawer();
  const direct = await page.context().newPage();
  await direct.goto(`${adminUrl}${PAGE}?drill=${passed.id}`);
  const second = direct.getByRole('dialog', { name: /^Restore drill/ });
  await expect(second).toContainText('Checks · 12/12 passed', { timeout: 20_000 });
  await expect(second.getByRole('heading', { name: /^Restore drill · / })).toContainText('Passed');
  await expect(second.getByRole('region', { name: 'Notes' })).toHaveCount(0);
  await expect(second.locator('li[data-passed="false"]')).toHaveCount(0);
  await direct.setViewportSize({ width: 1440, height: 900 });
  await shot(direct, 'drill-drawer-passed', 'viewport');
  await direct.close();

  await drawer.getByRole('button', { name: 'Close' }).last().click();
  await expect(drawer).toHaveCount(0);
  await expect(page).not.toHaveURL(/drill=/);
  expect(con.errors, con.errors.join('\n')).toEqual([]);

  for (const id of ['01j00000000000000000000000', 'not-a-ulid']) {
    const api = await adminApi(admin, 'GET', `/admin/backups/drills/${id}`);
    expect([api.status, api.json.error?.code], id).toEqual([404, 'not_found']);
    await page.goto(`${adminUrl}${PAGE}?drill=${id}`);
    await expect(drawer.getByRole('alert')).toContainText('We couldn’t load this drill', { timeout: 20_000 });
    await expect(heading(page)).toBeVisible();
  }
  await shot(page, 'drill-drawer-unknown', 'viewport');
  expect(con.errors, con.errors.join('\n')).toEqual([]);
});

test('down: card and page are red, both broken rules fire, one incident per rule, and a second evaluation opens none', async ({ page }) => {
  const con = watchConsole(page);
  cleanupBackupIncidents();
  backupsFake('down'); // runs the evaluator once
  const first = await overview();
  expect(first.summary.status).toBe('down');
  expect(first.summary.status_reasons).toEqual(['Last backup 31 h ago', 'WAL archiving failing · 37 failures in 24 h']);
  expect(first.alert_rules.map((r) => [r.key, r.state])).toEqual([['backup_stale', 'firing'], ['wal_archive_stale', 'firing'], ['restore_drill_overdue', 'ok']]);
  expect(first.open_incidents.map((i) => [i.title, i.severity]).sort()).toEqual([['Base backup age · Backups', 'sev2'], ['WAL archiving · Backups', 'sev2']]);
  const timelines = async () => Promise.all(first.open_incidents.map(async (i) => (await adminApi(admin, 'GET', `/admin/incidents/${i.id}`)).json.data.updates.length as number));
  const before = await timelines();
  evaluateAlerts();
  healthCheckNow(); // health:check + a third evaluation
  expect((await overview()).open_incidents.map((i) => i.id).sort()).toEqual(first.open_incidents.map((i) => i.id).sort());
  expect(await timelines(), 'no new timeline entries while the rules keep firing').toEqual(before);

  await openApp(page, '/integration-health');
  await expect(card(page)).toHaveAttribute('data-status', 'down', { timeout: 30_000 });
  await expect(card(page)).toContainText('Last backup 31 h ago');
  await expect(statusLine(page)).toHaveText('Production · 1 down');
  await expect(ruleRow(page, 'Base backup age')).toContainText('Firing · Backups');
  await expect(ruleRow(page, 'WAL archiving')).toContainText('Firing · Backups');
  await shotBoth(page, 'health-card-down');
  await card(page).click();
  await expect(heading(page).locator('..')).toContainText('Down');
  await expect(reasons(page).getByRole('listitem')).toHaveText(['Last backup 31 h ago', 'WAL archiving failing · 37 failures in 24 h']);
  await expect(tile(page, 'WAL archive')).toContainText('Failed to archive 00000001000000A2000000F3');
  await expect(tile(page, 'WAL archive')).toContainText('47 min ago');
  const link = reasons(page).getByRole('link', { name: /^View INC-\d{4}$/ });
  await expect(link).toBeVisible();
  await shotBoth(page, 'backups-down');
  await link.click();
  await expect(page.getByRole('list', { name: 'Timeline' })).toBeVisible();
  expect(con.errors, con.errors.join('\n')).toEqual([]);
});

for (const [what, rule, status, title, severity] of [
  ['base_backup', 'backup_stale', 'down', 'Base backup age · Backups', 'sev2'],
  ['wal', 'wal_archive_stale', 'down', 'WAL archiving · Backups', 'sev2'],
  ['drill', 'restore_drill_overdue', 'degraded', 'Restore drill · Backups', 'sev3'],
] as const) {
  test(`AC 3: only ${what} broken → ${status}, ${rule} fires and opens exactly one incident on backups`, async () => {
    backupsFake('healthy');
    cleanupBackupIncidents();
    expect((await overview()).open_incidents).toEqual([]);
    breakOne(what);
    healthCheckNow();
    const o = await overview();
    expect(o.summary.status, o.summary.status_reasons.join(' | ')).toBe(status);
    expect(o.alert_rules.filter((r) => r.state === 'firing').map((r) => r.key)).toEqual([rule]);
    expect(o.open_incidents.map((i) => [i.title, i.severity])).toEqual([[title, severity]]);
    const res = await adminApi(admin, 'GET', '/admin/health');
    expect(res.status, res.text.slice(0, 200)).toBe(200);
    const health = res.json.data as { groups: Array<{ components: Array<{ key: string; status: string }> }> };
    expect(health.groups.flatMap((g) => g.components).find((c) => c.key === 'backups')?.status, 'card status').toBe(status);
    evaluateAlerts();
    expect((await overview()).open_incidents.map((i) => i.id)).toEqual(o.open_incidents.map((i) => i.id));
  });
}

test('healthy: operational card and page with no reasons; no drills yet; the runbook button shows its path', async ({ page }) => {
  const con = watchConsole(page);
  backupsFake('healthy');
  cleanupBackupIncidents();
  healthCheckNow();
  const o = await overview();
  expect([o.summary.status, o.summary.status_reasons, o.summary.stale]).toEqual(['operational', [], false]);
  await openApp(page, '/integration-health');
  await expect(card(page)).toHaveAttribute('data-status', 'operational', { timeout: 30_000 });
  await expect(card(page)).toContainText(/Last restore drill\s*10 d( \d+ h)? ago · passed/);
  await expect(statusLine(page)).toHaveText('Production · all systems normal');
  await card(page).click();
  await expect(heading(page).locator('..')).toContainText('Operational');
  await expect(reasons(page)).toHaveCount(0);
  await expect(tile(page, 'Last restore drill')).toContainText('Passed 12/12');

  if (/^https?:/.test(o.runbook_url)) {
    const link = page.getByRole('link', { name: 'Read the runbook' });
    await expect(link).toHaveAttribute('href', o.runbook_url);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /noopener/);
  } else {
    expect(o.runbook_url).toBe('docs/deployment/BACKUP-RESTORE.md');
    const button = page.getByRole('button', { name: 'Read the runbook' });
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await button.click();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('runbook-path')).toHaveText(o.runbook_url);
  }
  await shotBoth(page, 'backups-healthy');

  removeDrills();
  await page.reload();
  const drills = page.getByRole('region', { name: 'Restore drills' });
  await expect(drills.getByText('No restore drills yet', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(drills).toContainText('Run the first drill — docs/deployment/BACKUP-RESTORE.md');
  await expect(reasons(page).getByRole('listitem')).toHaveText(['No restore drill yet']);
  await shotBoth(page, 'backups-no-drills');
  expect(con.errors, con.errors.join('\n')).toEqual([]);
});

test('never: the card has no data, the page shows "No backups reported yet", and no rule fires', async ({ page }) => {
  const con = watchConsole(page);
  backupsFake('never');
  cleanupBackupIncidents();
  healthCheckNow();
  const o = await overview();
  expect([o.summary.status, o.summary.configured, o.summary.status_reasons]).toEqual(['unknown', false, ['No backup report yet']]);
  expect(o.alert_rules.map((r) => r.state)).toEqual(['no_data', 'no_data', 'no_data']);
  expect(o.open_incidents).toEqual([]);
  await openApp(page, '/integration-health');
  await expect(card(page)).toHaveAttribute('data-status', 'unknown', { timeout: 30_000 });
  await expect(card(page)).toContainText('No data');
  await expect(card(page)).toContainText(/—\s*PITR window/);
  await expect(card(page)).toContainText(/Last base backup\s*—\s*WAL archive lag\s*—\s*Last restore drill\s*—/);
  await expect(card(page)).toContainText('No backup report yet');
  await shotBoth(page, 'health-card-never');
  await card(page).click();
  await expect(page.getByText('No backups reported yet', { exact: true })).toBeVisible();
  await expect(page.getByText(/Set BACKUP_REPORT_TOKEN on the API and the backup host/)).toBeVisible();
  await expect(page.getByText('Read the runbook', { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel('Backup policy', { exact: true })).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  await shotBoth(page, 'backups-never');
  expect(con.errors, con.errors.join('\n')).toEqual([]);
});

test('stale: no report for 3 h → degraded with the stale banner, card note included', async ({ page }) => {
  const con = watchConsole(page);
  backupsFake('healthy');
  cleanupBackupIncidents();
  silenceBackupHost(3);
  healthCheckNow();
  const o = await overview();
  expect([o.summary.status, o.summary.stale]).toEqual(['degraded', true]);
  expect(o.summary.status_reasons).toEqual(['No report from the backup host for 3 h']);
  await openApp(page, PAGE);
  await expect(page.getByRole('alert').filter({ hasText: 'Backup status is stale' })).toContainText(
    /the last report arrived 3 h( \d+ min)? ago \(expected every 15 min\)\. Check the backup host and BACKUP_REPORT_TOKEN\./,
    { timeout: 20_000 },
  );
  await expect(reasons(page).getByRole('listitem')).toHaveText(['No report from the backup host for 3 h']);
  await shotBoth(page, 'backups-stale');
  await page.goto(`${adminUrl}/integration-health`);
  await expect(card(page)).toHaveAttribute('data-status', 'degraded', { timeout: 20_000 });
  await expect(card(page)).toContainText('No report from the backup host for 3 h');
  expect(con.errors, con.errors.join('\n')).toEqual([]);
});

test('loading skeleton, then the load error with a working Try again', async ({ page }) => {
  const con = watchConsole(page);
  backupsFake('healthy');
  cleanupBackupIncidents();
  let release: () => void = () => undefined;
  const held = new Promise<void>((done) => (release = done));
  let mode: 'hold' | 'fail' | 'pass' = 'hold';
  await page.route(/\/api\/v1\/admin\/backups$/, async (route) => {
    if (mode === 'hold') await held;
    if (mode === 'pass') return route.fallback();
    return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"server_error","message":"x"}}' });
  });
  await openApp(page, PAGE);
  await expect(page.getByRole('status', { name: 'Loading backup status' })).toBeVisible({ timeout: 20_000 });
  await shotBoth(page, 'backups-loading');
  mode = 'fail';
  release();
  const alert = page.getByRole('alert').filter({ hasText: 'Couldn’t load backup status' });
  await expect(alert).toBeVisible({ timeout: 30_000 }); // after the query's own retries
  await shotBoth(page, 'backups-error');
  mode = 'pass';
  await alert.getByRole('button', { name: 'Try again' }).click();
  await expect(tile(page, 'Recoverable window')).toBeVisible();
  await expect(alert).toHaveCount(0);
  expect(con.errors, con.errors.join('\n')).toEqual([]);
});
