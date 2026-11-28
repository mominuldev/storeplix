import { expect, test, type Page } from '@playwright/test';
import { adminApi, adminLogin, adminUrl, reseedSuperAdmin, signInAdminApp, type AdminSession } from '../support/admin';
import { seedStaff, STAFF } from '../support/analytics';
import { tinker } from '../support/api';
import { watchConsole } from '../support/roles';
import { cleanupQaIncidents, healthCheckNow, healthFake, openIncidentApi, seedResolvedIncidents, shot } from '../support/observability';

/**
 * PHASE-9A §7, §9, §14.1 QA `phase9a-incidents` (P9A-26–P9A-28, S355, S356, AC 6):
 *  - super admin opens an incident in the dialog (client validation first) → detail → Post update to Identified →
 *    internal note → Edit details (owner = support staff) → Resolve (validation, impact before start) → resolved
 *    (actions gone, notes still allowed); every step audited;
 *  - 409 by working one incident in two tabs (Couldn’t post the update + Reload) and the API's incident_conflict /
 *    incident_resolved; list filters (status / severity, URL), Load more (cursor, 25), empty filter result;
 *    unknown / malformed incident ids.
 * QA incidents carry "QA9A" in the title and are removed afterwards.
 */
test.describe.configure({ mode: 'serial' });

let admin: AdminSession;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  reseedSuperAdmin();
  seedStaff(STAFF.support);
  cleanupQaIncidents();
  healthFake('degraded');
  healthCheckNow();
  admin = await adminLogin('admin-super-p9a-incidents');
});

test.afterAll(() => cleanupQaIncidents());

async function openApp(page: Page, path: string) {
  await signInAdminApp(page.context(), admin);
  await page.goto(`${adminUrl}${path}`);
}

function auditActions(incidentId: string): string[] {
  if (!/^[0-9a-z]{26}$/.test(incidentId)) throw new Error('id');
  const out = tinker(
    `echo json_encode(Illuminate\\Support\\Facades\\DB::table('audit_logs')->where('action','like','incident.%')->where('subject_id','${incidentId}')->orderBy('created_at')->orderBy('id')->get(['action','meta'])->map(fn($r)=>$r->action.' '.$r->meta)->all());`,
  );
  return JSON.parse(out.trim().split('\n').pop()!) as string[];
}

test('open → post update (identified) → note → edit owner → resolve, all in the UI, every action audited', async ({ page }) => {
  test.setTimeout(150_000);
  const con = watchConsole(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page, '/integration-health');
  await page.getByRole('button', { name: 'Open incident' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open incident' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('When you open it');
  await expect(dialog).toContainText('saved to the audit log');

  // Client validation: nothing sent.
  let posted = 0;
  page.on('request', (r) => r.method() === 'POST' && r.url().endsWith('/api/v1/admin/incidents') && posted++);
  await dialog.getByRole('button', { name: 'Open incident' }).click();
  await expect(dialog).toContainText('Give it a title of at least 5 characters.');
  await expect(dialog).toContainText('Choose a severity.');
  await expect(dialog).toContainText('Pick at least one affected component.');
  await expect(dialog).toContainText('The first update needs at least 10 characters.');
  await shot(page, 'dialog-open-incident-errors');
  expect(posted).toBe(0);

  const title = `QA9A Pathao bookings slow ${Date.now().toString(36)}`;
  await dialog.getByLabel('Title').fill(title);
  await dialog.getByRole('radio', { name: /SEV-2 · Partial/ }).check();
  await dialog.getByRole('button', { name: 'Affected components' }).click();
  await dialog.getByRole('group', { name: 'Monitored components' }).getByLabel('Pathao', { exact: true }).check();
  await dialog.getByRole('group', { name: 'Monitored components' }).getByLabel('Queue · tracking').check();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await dialog.getByLabel('First update').fill('Pathao booking calls take over 4 s for many shops.');
  await shot(page, 'dialog-open-incident');
  await dialog.getByRole('button', { name: 'Open incident' }).click();
  await expect(page).toHaveURL(/\/integration-health\/incidents\/[0-9a-z]{26}$/, { timeout: 20_000 });
  const id = page.url().split('/').pop()!;
  await expect(page.getByText(/INC-\d{4} opened\. On-call admins were emailed\./)).toBeVisible();
  expect(posted).toBe(1);

  // Detail (2151:11595).
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  const stepper = page.getByRole('list', { name: 'Incident status' });
  await expect(stepper.locator('[aria-current="step"]')).toContainText('Investigating');
  await expect(page.getByRole('list', { name: 'Timeline' }).getByRole('listitem')).toHaveCount(1);
  await expect(page.getByRole('list', { name: 'Affected components' })).toContainText('Pathao');
  await expect(page.getByRole('list', { name: 'Affected components' })).toContainText('Queue · tracking');

  // Post update: too short → error; then Identified.
  await page.getByRole('button', { name: 'Post update' }).click();
  const up = page.getByRole('dialog', { name: 'Post update' });
  await expect(up.getByRole('radio', { name: /Keep as Investigating/ })).toBeChecked();
  await up.getByRole('textbox', { name: 'Update' }).fill('short');
  await up.getByRole('button', { name: 'Post update' }).click();
  await expect(up).toContainText('Update needs at least 10 characters.');
  await up.getByRole('radio', { name: /^Identified/ }).check();
  await expect(up).toContainText('Investigating → Identified');
  await up.getByRole('textbox', { name: 'Update' }).fill('Cause found: Pathao token refresh is slow on their side.');
  await shot(page, 'dialog-post-update');
  await up.getByRole('button', { name: 'Post update' }).click();
  await expect(page.getByText(/Update posted\. INC-\d{4} is now Identified\./)).toBeVisible();
  await expect(stepper.locator('[aria-current="step"]')).toContainText('Identified');
  await expect(page.getByText(/Time to identify/)).toBeVisible();
  await expect(page.getByRole('list', { name: 'Timeline' }).getByRole('listitem')).toHaveCount(2);

  // Note (plain text, escaped: markup shows as text).
  const note = 'Ticket SP-9001 <b>not bold</b> with Pathao support.';
  await page.getByLabel('Add an internal note').fill(note);
  await page.getByRole('button', { name: 'Post note' }).click();
  await expect(page.getByText('Note added.')).toBeVisible();
  const first = page.getByRole('list', { name: 'Timeline' }).getByRole('listitem').first();
  await expect(first).toContainText('Note');
  await expect(first).toContainText(note);
  await expect(first.locator('b')).toHaveCount(0);

  // Edit details: owner → support staff (from /admin/incidents/owners).
  await page.getByRole('button', { name: 'Edit details' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit details' });
  await expect(edit.getByLabel('First update')).toHaveCount(0);
  const owner = edit.getByLabel('Owner');
  await expect(owner.locator('option', { hasText: 'E2E support staff' })).toHaveCount(1);
  await owner.selectOption({ label: 'E2E support staff' });
  await edit.getByRole('radio', { name: /SEV-1 · Major/ }).check();
  await shot(page, 'dialog-edit-details');
  await edit.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByText('Details saved.')).toBeVisible();
  await expect(page.getByRole('main').getByText('Owner E2E support staff', { exact: false })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Timeline' }).getByRole('listitem')).toHaveCount(3); // no entry for edits

  await shot(page, 'incident-detail-open');

  // Resolve: validation, impact before start, then resolve.
  await page.getByRole('button', { name: 'Resolve incident' }).click();
  const res = page.getByRole('dialog', { name: /^Resolve INC-/ });
  await res.getByRole('button', { name: 'Resolve incident' }).click();
  await expect(res).toContainText('Choose a cause.');
  await expect(res).toContainText('The resolution summary needs at least 10 characters.');
  await res.getByLabel('Impact ended at').fill('2020-01-01T10:00');
  await res.getByRole('radio', { name: /Provider issue/ }).check();
  await res.getByLabel('Resolution summary').fill('Pathao fixed their token service; bookings back under 1 s.');
  await res.getByRole('button', { name: 'Resolve incident' }).click();
  await expect(res).toContainText('Can’t be before the start');
  // API bound too (§7.7).
  const d0 = (await adminApi(admin, 'GET', `/admin/incidents/${id}`)).json.data;
  const before = await adminApi(admin, 'POST', `/admin/incidents/${id}/resolve`, {
    revision: d0.revision,
    impact_ended_at: '2020-01-01T00:00:00Z',
    cause: 'provider',
    summary: 'Should be refused by the bound.',
  });
  expect([before.status, before.json.error?.code, before.json.error?.details?.fields?.impact_ended_at ?? before.json.error?.details]).toMatchObject([422, 'validation_failed', expect.anything()]);
  const future = await adminApi(admin, 'POST', `/admin/incidents/${id}/resolve`, {
    revision: d0.revision,
    impact_ended_at: new Date(Date.now() + 3_600_000).toISOString(),
    cause: 'provider',
    summary: 'Should be refused by the bound.',
  });
  expect(future.status).toBe(422);
  // A minute after the start, so the minute-precision input is never before started_at.
  await res.getByLabel('Impact ended at').fill(dhakaInput(new Date(Math.max(Date.now() - 1000, new Date(d0.started_at).getTime() + 60_000))));
  await shot(page, 'dialog-resolve');
  // If the open happened < 1 min ago the input may be in the future; wait for it then.
  const wait = new Date(d0.started_at).getTime() + 61_000 - Date.now();
  if (wait > 0) await page.waitForTimeout(wait);
  await res.getByRole('button', { name: 'Resolve incident' }).click();
  await expect(page.getByText(/INC-\d{4} resolved\./)).toBeVisible({ timeout: 15_000 });
  await expect(stepper.locator('li').filter({ hasText: 'Resolved' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Post update' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Resolve incident' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit details' })).toHaveCount(0);
  // Notes stay allowed after resolve (P9A-27).
  await page.getByLabel('Add an internal note').fill('Post-mortem scheduled.');
  await page.getByRole('button', { name: 'Post note' }).click();
  await expect(page.getByText('Note added.')).toBeVisible();
  await shot(page, 'incident-detail-resolved');

  // Audit (S356): one row per action, platform actor, meta never holds the bodies.
  const audit = auditActions(id);
  expect(audit.map((a) => a.split(' ')[0])).toEqual([
    'incident.opened',
    'incident.update_posted',
    'incident.note_added',
    'incident.details_updated',
    'incident.resolved',
    'incident.note_added',
  ]);
  expect(audit.find((a) => a.startsWith('incident.details_updated'))).toContain(`"changed":["severity","owner"]`);
  for (const a of audit) {
    expect(a).not.toContain('Pathao booking calls');
    expect(a).not.toContain('SP-9001');
    expect(a).not.toContain('Post-mortem');
  }
  expect(con.errors, con.errors.join('\n')).toEqual([]);
});

function dhakaInput(d: Date): string {
  const t = new Date(d.getTime() + 6 * 3_600_000);
  return t.toISOString().slice(0, 16);
}

test('P9A-QA-2: resolving in the same minute it was opened, with the dialog’s default "Impact ended at"', async ({ page }) => {
  // Regression: the dialog has minute precision; the API used to compare with second precision and answer 422. It now
  // accepts a value inside started_at's minute and clamps it to started_at.
  test.setTimeout(150_000); // may wait up to ~60 s for the right second before opening
  await page.setViewportSize({ width: 1440, height: 900 });
  // Open at second ≥ 5 of a minute so the default (this minute, :00) is before started_at.
  const s = new Date().getSeconds();
  if (s < 5 || s > 45) await page.waitForTimeout(((65 - s) % 60) * 1000);
  const inc = await openIncidentApi(admin, 'QA9A same-minute resolve');
  await openApp(page, `/integration-health/incidents/${inc.id}`);
  await page.getByRole('button', { name: 'Resolve incident' }).click();
  const res = page.getByRole('dialog', { name: /^Resolve INC-/ });
  await res.getByRole('radio', { name: /Unknown/ }).check();
  await res.getByLabel('Resolution summary').fill('Opened by mistake, closing right away.');
  await res.getByRole('button', { name: 'Resolve incident' }).click();
  await expect(page.getByText(/INC-\d{4} resolved\./)).toBeVisible({ timeout: 15_000 });
});

test('409: two tabs on one incident → "Couldn’t post the update" + Reload; API incident_conflict / incident_resolved', async ({ browser }) => {
  test.setTimeout(90_000);
  const inc = await openIncidentApi(admin, 'QA9A two tabs');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await signInAdminApp(ctx, admin);
  const a = await ctx.newPage();
  const b = await ctx.newPage();
  for (const p of [a, b]) {
    await p.goto(`${adminUrl}/integration-health/incidents/${inc.id}`);
    await expect(p.getByRole('button', { name: 'Post update' })).toBeVisible({ timeout: 20_000 });
  }
  // Tab A moves it to Monitoring.
  await a.getByRole('button', { name: 'Post update' }).click();
  await a.getByRole('dialog', { name: 'Post update' }).getByRole('radio', { name: /^Monitoring/ }).check();
  await a.getByRole('dialog', { name: 'Post update' }).getByRole('textbox', { name: 'Update' }).fill('Fix deployed by Pathao, watching.');
  await a.getByRole('dialog', { name: 'Post update' }).getByRole('button', { name: 'Post update' }).click();
  await expect(a.getByText(/is now Monitoring/)).toBeVisible();
  // Tab B still holds revision 1.
  await b.getByRole('button', { name: 'Post update' }).click();
  const dlg = b.getByRole('dialog', { name: 'Post update' });
  const text = 'Still seeing slow bookings in Dhaka.';
  await dlg.getByRole('textbox', { name: 'Update' }).fill(text);
  await dlg.getByRole('button', { name: 'Post update' }).click();
  const conflict = dlg.getByRole('alert').filter({ hasText: 'Couldn’t post the update' });
  await expect(conflict).toBeVisible();
  await expect(dlg.getByRole('textbox', { name: 'Update' })).toHaveValue(text);
  await shot(b, 'dialog-409');
  await conflict.getByRole('button', { name: 'Reload' }).click();
  await expect(conflict).toHaveCount(0);
  await expect(dlg.getByRole('radio', { name: /Keep as Monitoring/ })).toBeVisible();
  await dlg.getByRole('button', { name: 'Post update' }).click();
  await expect(b.getByText(/Update posted\./)).toBeVisible();
  await ctx.close();

  // API: stale revision → 409 incident_conflict; resolved → 409 incident_resolved; note after resolve OK.
  const cur = (await adminApi(admin, 'GET', `/admin/incidents/${inc.id}`)).json.data;
  const stale = await adminApi(admin, 'POST', `/admin/incidents/${inc.id}/updates`, { revision: cur.revision - 1, status: null, body: 'Stale revision update.' });
  expect([stale.status, stale.json.error?.code]).toEqual([409, 'incident_conflict']);
  const noRev = await adminApi(admin, 'POST', `/admin/incidents/${inc.id}/updates`, { status: null, body: 'Missing revision update.' });
  expect([noRev.status, noRev.json.error?.code]).toEqual([422, 'validation_failed']);
  const r = await adminApi(admin, 'POST', `/admin/incidents/${inc.id}/resolve`, { revision: cur.revision, impact_ended_at: new Date().toISOString(), cause: 'unknown', summary: 'Resolved by the QA spec.' });
  expect(r.status, r.text).toBe(200);
  const after = await adminApi(admin, 'POST', `/admin/incidents/${inc.id}/updates`, { revision: r.json.data.revision, status: null, body: 'Update after resolve.' });
  expect([after.status, after.json.error?.code]).toEqual([409, 'incident_resolved']);
  const patch = await adminApi(admin, 'PATCH', `/admin/incidents/${inc.id}`, { revision: r.json.data.revision, title: 'QA9A after resolve' });
  expect([patch.status, patch.json.error?.code]).toEqual([409, 'incident_resolved']);
  const n = await adminApi(admin, 'POST', `/admin/incidents/${inc.id}/notes`, { body: 'Note after resolve.' });
  expect(n.status, n.text).toBe(200);
  // Owner must hold manage_incidents (read-only staff refused).
  seedStaff(STAFF.readOnly);
  const ro = JSON.parse(tinker(`echo json_encode(App\\Domain\\Identity\\Models\\User::where('email','${STAFF.readOnly.email}')->value('id'));`).trim().split('\n').pop()!);
  const inc2 = await openIncidentApi(admin, 'QA9A owner rule');
  const bad = await adminApi(admin, 'PATCH', `/admin/incidents/${inc2.id}`, { revision: inc2.revision, owner_id: ro });
  expect([bad.status, bad.json.error?.code]).toEqual([422, 'incident_owner_invalid']);
  // Bodies over 5,000 chars refused.
  const long = await adminApi(admin, 'POST', `/admin/incidents/${inc2.id}/notes`, { body: 'x'.repeat(5001) });
  expect([long.status, long.json.error?.code]).toEqual([422, 'validation_failed']);
});

test('incidents list: status / severity filters (URL), counts, Load more, empty filter result', async ({ page }) => {
  test.setTimeout(150_000);
  seedResolvedIncidents(26, 'list');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page, '/integration-health/incidents');
  const table = page.getByRole('table', { name: 'Incidents' });
  await expect(table.getByRole('row').filter({ hasText: /INC-\d{4}/ }).first()).toBeVisible({ timeout: 20_000 });
  await expect(table.getByRole('row').filter({ hasText: /INC-\d{4}/ })).toHaveCount(25);
  const listApi = (await adminApi(admin, 'GET', '/admin/incidents')).json;
  expect(listApi.data).toHaveLength(25);
  expect(listApi.meta.next_cursor).toBeTruthy();
  const status = page.getByRole('tablist', { name: 'Status' });
  await expect(status.getByRole('tab', { name: `All · ${listApi.meta.counts.all}` })).toBeVisible();
  await shot(page, 'incidents-list');

  // Load more (cursor).
  await page.getByRole('button', { name: /Load more/ }).click();
  await expect.poll(() => table.getByRole('row').filter({ hasText: /INC-\d{4}/ }).count()).toBeGreaterThan(25);
  // Newest first.
  const started = (await adminApi(admin, 'GET', '/admin/incidents?per_page=100')).json.data.map((i: { started_at: string }) => i.started_at);
  expect([...started].sort().reverse()).toEqual(started);

  // Status filter.
  await status.getByRole('tab', { name: /^Resolved/ }).click();
  await expect(page).toHaveURL(/status=resolved/);
  await expect(table.getByRole('row').filter({ hasText: /INC-\d{4}/ }).first()).toBeVisible();
  const incRows = table.getByRole('row').filter({ hasText: /INC-\d{4}/ });
  await expect.poll(() => incRows.filter({ hasNotText: 'Resolved' }).count()).toBe(0);
  await expect(incRows.first()).toBeVisible();
  const resolvedApi = (await adminApi(admin, 'GET', '/admin/incidents?filter[status]=resolved&per_page=100')).json.data;
  expect(resolvedApi.every((i: { status: string }) => i.status === 'resolved')).toBe(true);
  await status.getByRole('tab', { name: /^Ongoing/ }).click();
  await expect(page).toHaveURL(/status=ongoing/);
  const ongoingApi = (await adminApi(admin, 'GET', '/admin/incidents?filter[status]=ongoing&per_page=100')).json.data;
  expect(ongoingApi.every((i: { status: string }) => i.status !== 'resolved')).toBe(true);

  // Severity filter.
  await page.getByRole('tablist', { name: 'Severity' }).getByRole('tab', { name: 'SEV-3' }).click();
  await expect(page).toHaveURL(/severity=sev3/);
  const sev3 = (await adminApi(admin, 'GET', '/admin/incidents?filter[status]=ongoing&filter[severity]=sev3')).json.data;
  if (sev3.length === 0) await expect(page.getByText('No SEV-3 incidents')).toBeVisible();
  else await expect.poll(() => incRows.filter({ hasNotText: 'SEV-3' }).count()).toBe(0);
  const badFilter = await adminApi(admin, 'GET', '/admin/incidents?filter[severity]=sev9');
  expect(badFilter.status).toBe(422);

  // Empty filter result (2154:11315): forced, then Clear filters.
  await page.route('**/api/v1/admin/incidents?*', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, data: [], meta: { ...body.meta, next_cursor: null } } });
  });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
  await shot(page, 'incidents-filter-empty');
  await page.unroute('**/api/v1/admin/incidents?*');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page).not.toHaveURL(/status=|severity=/);

  // Row opens the detail.
  await table.getByRole('row').filter({ hasText: /INC-\d{4}/ }).first().click();
  await expect(page).toHaveURL(/\/integration-health\/incidents\/[0-9a-z]{26}$/);
});

test('unknown and malformed incident ids: 404 (API) and "This incident doesn’t exist"', async ({ page }) => {
  const missing = '01aaaaaaaaaaaaaaaaaaaaaaaa';
  for (const path of [`/admin/incidents/${missing}`, `/admin/incidents/${missing}/metrics`, '/admin/incidents/not-a-ulid', "/admin/incidents/1'%20or%201=1"]) {
    const r = await adminApi(admin, 'GET', path);
    expect([r.status, r.json.error?.code], path).toEqual([404, 'not_found']);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page, `/integration-health/incidents/${missing}`);
  await expect(page.getByText('This incident doesn’t exist')).toBeVisible({ timeout: 20_000 });
});
