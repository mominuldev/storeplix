import { expect, test } from '@playwright/test';
import { adminApi, adminLogin, adminUrl, reseedSuperAdmin, signInAdminApp, type AdminSession } from '../support/admin';
import { seedStaff, STAFF } from '../support/analytics';
import { apiCall, createTenant, type ThrowawayTenant } from '../support/api';
import { cleanupQaIncidents, healthCheckNow, healthFake, openIncidentApi } from '../support/observability';

/**
 * PHASE-9A §2, §10.1, P9A-30, S354 (access): `view_system_health` for every platform role (SA, BI, SU, RO),
 * `manage_incidents` for SA and SU only. Every §10.1 admin route × role; merchant session and anonymous calls never
 * reach `/admin/*`; read-only and billing staff see the pages, the status line and the dashboard card but no Open
 * incident / Post update / Resolve / Edit details / note form; support sees them.
 * No platform role lacks `view_system_health`, so "can't reach the pages" is covered by anonymous / merchant only.
 */
test.describe.configure({ mode: 'serial' });

const BILLING = { email: 'e2e-billing9a@storeplix.com', password: 'password', totpSecret: 'MJUWY3DJNZTTSYLBMJUWY3DJNZTTSYLB', role: 'billing' } as const;

let sa: AdminSession;
let su: AdminSession;
let bi: AdminSession;
let ro: AdminSession;
let merchant: ThrowawayTenant;
let incidentId: string;
let revision: number;

test.beforeAll(async () => {
  test.setTimeout(240_000);
  reseedSuperAdmin();
  seedStaff(STAFF.support);
  seedStaff(STAFF.readOnly);
  seedStaff(BILLING);
  cleanupQaIncidents();
  healthFake('degraded');
  healthCheckNow();
  sa = await adminLogin('admin-super-p9a-access');
  su = await adminLogin('admin-support-p9a', STAFF.support);
  ro = await adminLogin('admin-readonly-p9a', STAFF.readOnly);
  bi = await adminLogin('admin-billing-p9a', BILLING);
  merchant = await createTenant('p9aacc');
  const inc = await openIncidentApi(sa, 'QA9A access matrix');
  incidentId = inc.id;
  revision = inc.revision;
});

test.afterAll(() => {
  merchant?.cleanup();
  cleanupQaIncidents();
});

const reads = () => [
  ['GET', '/admin/health'],
  ['GET', '/admin/health?range=30d'],
  ['GET', '/admin/health/summary'],
  ['GET', '/admin/incidents'],
  ['GET', `/admin/incidents/${incidentId}`],
  ['GET', `/admin/incidents/${incidentId}/metrics`],
] as const;

const writes = (): Array<[string, string, unknown]> => [
  ['GET', '/admin/incidents/owners', undefined],
  ['POST', '/admin/incidents', { title: 'QA9A forbidden open', severity: 'sev3', components: ['email'], status: 'investigating', body: 'Should never be created.' }],
  ['PATCH', `/admin/incidents/${incidentId}`, { revision, title: 'QA9A forbidden edit' }],
  ['POST', `/admin/incidents/${incidentId}/updates`, { revision, status: null, body: 'Forbidden update body.' }],
  ['POST', `/admin/incidents/${incidentId}/notes`, { body: 'Forbidden note.' }],
  ['POST', `/admin/incidents/${incidentId}/resolve`, { revision, impact_ended_at: new Date().toISOString(), cause: 'unknown', summary: 'Forbidden resolve.' }],
];

test('view_system_health: every role reads every health and incident route', async () => {
  for (const who of [sa, su, bi, ro]) {
    for (const [m, p] of reads()) {
      const r = await adminApi(who, m, p);
      expect(r.status, `${who.user.email} ${m} ${p}: ${r.text.slice(0, 200)}`).toBe(200);
    }
    const me = await adminApi(who, 'GET', `/admin/incidents/${incidentId}`);
    const canManage = who === sa || who === su;
    expect(me.json.data.can, who.user.email).toMatchObject({ update: canManage, resolve: canManage, edit: canManage, note: canManage });
  }
});

test('manage_incidents: billing and read-only get 403 forbidden on every write; nothing changes', async () => {
  for (const who of [bi, ro]) {
    for (const [m, p, body] of writes()) {
      const r = await adminApi(who, m, p, body);
      expect([r.status, r.json.error?.code], `${who.user.email} ${m} ${p}: ${r.text.slice(0, 200)}`).toEqual([403, 'forbidden']);
    }
  }
  const after = (await adminApi(sa, 'GET', `/admin/incidents/${incidentId}`)).json.data;
  expect([after.revision, after.title, after.updates.length, after.status]).toEqual([revision, 'QA9A access matrix', 1, 'investigating']);
  const list = (await adminApi(sa, 'GET', '/admin/incidents?per_page=100')).json.data;
  expect(list.some((i: { title: string }) => i.title === 'QA9A forbidden open')).toBe(false);
});

test('support (SU) can work an incident: owners, update, note', async () => {
  const owners = await adminApi(su, 'GET', '/admin/incidents/owners');
  expect(owners.status).toBe(200);
  expect(owners.json.data[0].is_you).toBe(true);
  const emails = owners.json.data.map((o: { user: { email?: string; name: string } }) => o.user.email ?? o.user.name);
  expect(emails.join(' ')).not.toContain(STAFF.readOnly.email);
  const up = await adminApi(su, 'POST', `/admin/incidents/${incidentId}/updates`, { revision, status: 'identified', body: 'Support identified the cause.' });
  expect(up.status, up.text).toBe(200);
  expect(up.json.data.status).toBe('identified');
  revision = up.json.data.revision;
  const note = await adminApi(su, 'POST', `/admin/incidents/${incidentId}/notes`, { body: 'Support note.' });
  expect(note.status, note.text).toBe(200);
});

test('merchant session and anonymous calls never reach /admin health or incidents', async () => {
  const all: Array<[string, string, unknown?]> = [...reads().map(([m, p]) => [m, p] as [string, string]), ...writes()];
  for (const [m, p, body] of all) {
    const mr = await apiCall(merchant.session, m, p, body === undefined ? {} : { json: body });
    expect([401, 403], `merchant ${m} ${p}: ${mr.status}`).toContain(mr.status);
    const an = await apiCall(null, m, p, body === undefined ? {} : { json: body });
    expect([401, 403], `anonymous ${m} ${p}: ${an.status}`).toContain(an.status);
  }
});

test('UI: read-only and billing see health, the status line and the card, but no incident actions', async ({ browser }) => {
  test.setTimeout(120_000);
  for (const who of [ro, bi]) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await signInAdminApp(ctx, who);
    await page.goto(`${adminUrl}/`);
    await expect(page.getByRole('complementary', { name: 'Platform navigation' }).getByRole('link', { name: /^Production · / })).toHaveText(/1 degraded/, { timeout: 20_000 });
    await expect(page.getByRole('link', { name: 'Integration health · last 24 h' })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Platform navigation' }).getByRole('link', { name: /^Integration health/ })).toBeVisible();

    await page.goto(`${adminUrl}/integration-health`);
    await expect(page.getByRole('region', { name: 'Platform services' })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Open incident' })).toHaveCount(0);

    await page.goto(`${adminUrl}/integration-health/incidents`);
    await expect(page.getByRole('table', { name: 'Incidents' }).getByRole('row').filter({ hasText: /INC-\d{4}/ }).first()).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Open incident' })).toHaveCount(0);

    await page.goto(`${adminUrl}/integration-health/incidents/${incidentId}`);
    await expect(page.getByRole('list', { name: 'Timeline' })).toBeVisible({ timeout: 20_000 });
    for (const name of ['Post update', 'Resolve incident', 'Edit details', 'Post note']) await expect(page.getByRole('button', { name })).toHaveCount(0);
    await expect(page.getByLabel('Add an internal note')).toHaveCount(0);
    await ctx.close();
  }
});

test('UI: support sees Open incident, Post update, Resolve, Edit details and the note form', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await signInAdminApp(ctx, su);
  await page.goto(`${adminUrl}/integration-health`);
  await expect(page.getByRole('button', { name: 'Open incident' })).toBeVisible({ timeout: 20_000 });
  await page.goto(`${adminUrl}/integration-health/incidents/${incidentId}`);
  for (const name of ['Post update', 'Resolve incident', 'Edit details']) await expect(page.getByRole('button', { name })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByLabel('Add an internal note')).toBeVisible();
  await ctx.close();
});

test('signed out: /integration-health sends you to sign in', async ({ page }) => {
  await page.goto(`${adminUrl}/integration-health`);
  await expect(page).toHaveURL(/\/login|\/sign-in/, { timeout: 20_000 });
});
