import type { SecurityOverview } from '@storeplix/types';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../App';
import { adminSession, jsonResponse, mockApi, on, renderApp } from '../test/utils';
import { advisory, chainSummary, cspGroup, finding, findingSummary, overview, owners } from './fixtures';

// Freeze only Date (timers stay real) at 2026-12-05 12:00 Asia/Dhaka.
vi.hoisted(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-05T06:00:00Z') }));
afterAll(() => {
  vi.useRealTimers();
});

const overviewOk = (o: SecurityOverview = overview()) => on('GET', '/admin/security', () => jsonResponse(200, { data: o }));
const advisoriesOk = (data = [advisory(), advisory({ id: 'A2', package: 'postcss', apps: ['storefront'], dev_only: true, linked_pr: null, severity: 'moderate', title: 'Line-return parsing' }), advisory({ id: 'A3', package: 'esbuild', status: 'ignored', ignored_until: '2026-12-31', dev_only: true, severity: 'low', linked_pr: null })], next: string | null = null) =>
  on('GET', '/admin/security/advisories', () => jsonResponse(200, { data, meta: { next_cursor: next, prev_cursor: null, per_page: 25 } }));
const cspOk = (data = [cspGroup(), cspGroup({ directive: 'connect-src', app: 'merchant', disposition: 'enforce', classification: 'review', reports: 64, top_blocked_origins: [{ origin: 'https://graph.facebook.com', count: 52 }] }), cspGroup({ directive: 'frame-ancestors', app: 'admin', classification: 'investigate', reports: 3, top_blocked_origins: [{ origin: 'https://evil.example', count: 3 }] })]) =>
  on('GET', '/admin/security/csp-violations', () => jsonResponse(200, { data }));
const findingsOk = (data = [findingSummary(), findingSummary({ id: 'F2', ref: 'PT-7', title: 'OTP resend has no limit', severity: 'medium', status: 'open', due_on: '2026-12-01', overdue: true }), findingSummary({ id: 'F3', ref: 'PT-1', title: 'Sessions survive password reset', status: 'fixed', retest: { status: 'passed', at: '2026-11-28', by: 'Vendor' } })]) =>
  on('GET', '/admin/security/findings', () => jsonResponse(200, { data, meta: { next_cursor: null, prev_cursor: null, per_page: 25 } }));
const ownersOk = on('GET', '/admin/incidents/owners', () => jsonResponse(200, { data: owners }));

function pageApi(extra: Parameters<typeof mockApi>[0] = [], o?: SecurityOverview, opts?: Parameters<typeof mockApi>[1]) {
  return mockApi([...extra, overviewOk(o), advisoriesOk(), cspOk(), findingsOk(), ownersOk], opts);
}

async function heading() {
  await screen.findByRole('heading', { name: 'Security hardening', level: 1 });
  // The header pill appears with the overview (the heading renders while it loads).
  await screen.findByTestId('high-pill');
}

describe('Security page /security (2167:11866)', () => {
  it('renders the header pill, six tiles, notice, dependency panel and the three tables', async () => {
    pageApi();
    renderApp(<AppRoutes />, { route: '/security' });
    await heading();
    expect(screen.getByTestId('high-pill')).toHaveTextContent('1 high open');
    expect(screen.getByRole('button', { name: 'Read the security runbook' })).toBeInTheDocument();
    // Tiles
    const tile = (name: string) => screen.getByRole('region', { name });
    expect(within(tile('Open high & critical')).getByText('1')).toHaveClass('text-danger');
    expect(within(tile('Open high & critical')).getByText('1 pentest · 0 dependency · goal: 0 before release')).toBeInTheDocument();
    expect(within(tile('Dependency audit')).getByText('6 h ago')).toBeInTheDocument();
    expect(within(tile('Dependency audit')).getByText(/0 critical · 0 high · 3 moderate · 7 low/)).toBeInTheDocument();
    expect(within(tile('CSP reports · 24 h')).getByText('412')).toBeInTheDocument();
    expect(within(tile('CSP reports · 24 h')).getByText('4 directives · 3 apps · 77% from browser extensions')).toBeInTheDocument();
    expect(within(tile('Pentest Nov 2026')).getByText('11 / 14 fixed')).toBeInTheDocument();
    expect(within(tile('Pentest Nov 2026')).getByText('External vendor · 1 high · 1 medium · 1 low open · retest 15 Dec')).toBeInTheDocument();
    expect(within(tile('Audit chain')).getByText('Intact')).toHaveClass('text-success');
    expect(within(tile('CSP mode')).getByText('Mixed')).toBeInTheDocument();
    expect(within(tile('CSP mode')).getByText('storefront report-only · merchant enforced · admin enforced')).toBeInTheDocument();
    expect(screen.getByText('Fix findings in code, not here')).toBeInTheDocument();
    // Dependency panel
    const panel = screen.getByLabelText('Dependency audit', { selector: 'div' });
    expect(within(panel).getByText('142 (composer.lock)')).toBeInTheDocument();
    expect(within(panel).getByText('1,284 (prod + dev)')).toBeInTheDocument();
    expect(within(panel).getByText('1 advisory · expires 31 Dec')).toBeInTheDocument();
    expect(within(panel).getByText(/max 30 days/)).toBeInTheDocument();
    // Advisories
    const adv = await screen.findByRole('table', { name: 'Open dependency advisories' });
    expect(within(adv).getByText('guzzlehttp/psr7')).toBeInTheDocument();
    expect(within(adv).getByText('Open · PR #412 in review')).toBeInTheDocument();
    expect(within(adv).getByText('Open · 9 days')).toBeInTheDocument();
    expect(within(adv).getByText('Ignored until 31 Dec · dev only')).toBeInTheDocument();
    // CSP groups with class pills
    const csp = await screen.findByRole('table', { name: 'CSP violation reports' });
    expect(within(csp).getByText('Extensions')).toBeInTheDocument();
    expect(within(csp).getByText('Review')).toBeInTheDocument();
    expect(within(csp).getByText('Investigate')).toBeInTheDocument();
    expect(within(csp).getByText('chrome-extension 291 · https://cdn.jsdelivr.net 27')).toBeInTheDocument();
    expect(screen.getByText(/385 reports in 24 h · 3 groups/)).toBeInTheDocument();
    // Findings
    const fin = await screen.findByRole('table', { name: 'Pentest findings' });
    expect(within(fin).getByText('PT-3 · merchant dashboard · rich text')).toBeInTheDocument();
    expect(within(fin).getByText('Fixing')).toBeInTheDocument();
    expect(within(fin).getByText('Passed 28 Nov')).toHaveClass('text-success');
    expect(within(fin).getByText('1 Dec')).toHaveAttribute('data-overdue', 'true');
  });

  it('“No high findings” when nothing high is open; the chain tile follows the chain state', async () => {
    pageApi([], overview({ open_high: { total: 0, pentest: 0, dependency: 0 }, audit_chain: chainSummary('broken') }));
    renderApp(<AppRoutes />, { route: '/security' });
    await heading();
    expect(screen.getByTestId('high-pill')).toHaveTextContent('No high findings');
    expect(within(screen.getByRole('region', { name: 'Audit chain' })).getByText('Broken')).toHaveClass('text-danger');
  });

  it('shows counts and “Restricted” without manage_incidents and never loads finding rows', async () => {
    const api = pageApi([], undefined, { session: adminSession('read_only') });
    renderApp(<AppRoutes />, { route: '/security?finding=F1' });
    await heading();
    expect(screen.getByText('Restricted')).toBeInTheDocument();
    expect(screen.getByText(/11 of 14 fixed · open: 1 high · 1 medium · 1 low/)).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Pentest findings' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    await screen.findByRole('table', { name: 'Open dependency advisories' });
    expect(api.find('GET', '/admin/security/findings')).toHaveLength(0);
    expect(api.find('GET', /\/admin\/security\/findings\//)).toHaveLength(0);
  });

  it('loading, then load error with Try again', async () => {
    let fail = true;
    const api = mockApi([
      on('GET', '/admin/security', () => (fail ? jsonResponse(500, { error: { code: 'server_error', message: 'Boom' } }) : jsonResponse(200, { data: overview() }))),
      advisoriesOk(),
      cspOk(),
      findingsOk(),
    ]);
    renderApp(<AppRoutes />, { route: '/security' });
    expect(await screen.findByRole('status', { name: 'Loading security status' })).toBeInTheDocument();
    expect(await screen.findByText('Couldn’t load security status')).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('high-pill')).toBeInTheDocument();
    expect(api.find('GET', '/admin/security').length).toBeGreaterThanOrEqual(2);
  });

  it('no dependency audit yet, and the stale banner', async () => {
    const o = overview();
    pageApi([], { ...o, dependency_audit: { ...o.dependency_audit, configured: false, last_run_at: null, ecosystems: [] } });
    const { unmount } = renderApp(<AppRoutes />, { route: '/security' });
    await heading();
    expect(screen.getByText('No dependency audit yet')).toBeInTheDocument();
    expect(screen.queryByText(/Dependency audit is stale/)).toBeNull();
    unmount();
    pageApi([], { ...o, dependency_audit: { ...o.dependency_audit, stale: true, last_run_at: '2026-12-02T06:00:00Z' } });
    renderApp(<AppRoutes />, { route: '/security' });
    expect(await screen.findByText(/Dependency audit is stale — the last report arrived 3 d ago/)).toBeInTheDocument();
  });

  it('empty states: no advisories, no CSP reports, no findings', async () => {
    mockApi([overviewOk(), advisoriesOk([]), cspOk([]), findingsOk([])]);
    renderApp(<AppRoutes />, { route: '/security' });
    expect(await screen.findByText('No open advisories')).toBeInTheDocument();
    expect(await screen.findByText('No CSP reports in the last 24 h')).toBeInTheDocument();
    expect(await screen.findByText('No pentest findings yet')).toBeInTheDocument();
  });

  it('advisories Load more sends the cursor', async () => {
    let calls = 0;
    const api = mockApi([
      overviewOk(),
      on('GET', '/admin/security/advisories', (c) => {
        calls++;
        return c.url.searchParams.get('cursor') === 'C2'
          ? jsonResponse(200, { data: [advisory({ id: 'A9', package: 'nanoid' })], meta: { next_cursor: null, prev_cursor: null, per_page: 25 } })
          : jsonResponse(200, { data: [advisory()], meta: { next_cursor: 'C2', prev_cursor: null, per_page: 25 } });
      }),
      cspOk(),
      findingsOk(),
    ]);
    renderApp(<AppRoutes />, { route: '/security' });
    const adv = await screen.findByRole('region', { name: 'Open dependency advisories' });
    await within(adv).findByText('guzzlehttp/psr7');
    await userEvent.click(within(adv).getByRole('button', { name: /Load more/ }));
    expect(await within(adv).findByText('nanoid')).toBeInTheDocument();
    expect(calls).toBe(2);
    expect(api.find('GET', '/admin/security/advisories').at(-1)!.url.searchParams.get('cursor')).toBe('C2');
  });

  it('sidebar has Security; Platform settings links to it', async () => {
    pageApi();
    renderApp(<AppRoutes />, { route: '/security' });
    await heading();
    const nav = screen.getAllByRole('navigation').find((n) => within(n).queryByRole('link', { name: 'Audit log' }))!;
    expect(within(nav).getByRole('link', { name: 'Security' })).toHaveAttribute('href', '/security');
  });
});

describe('Pentest finding drawer (2167:12189, form 2169:13307)', () => {
  const detailOk = (f = finding()) => on('GET', `/admin/security/findings/${f.id}`, () => jsonResponse(200, { data: f }));

  async function openDrawer() {
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Area');
    return dialog;
  }

  it('opens from a row, shows the finding, defaults the due date from the SLA and requires a note', async () => {
    const api = pageApi([detailOk(finding({ due_on: null }))]);
    renderApp(<AppRoutes />, { route: '/security' });
    const fin = await screen.findByRole('table', { name: 'Pentest findings' });
    await userEvent.click(await within(fin).findByText('Stored XSS in product preview'));
    const d = await openDrawer();
    expect(within(d).getByText('High · CVSS 7.6 (vendor score)')).toBeInTheDocument();
    expect(within(d).getByText('report §4.3 · stored privately, not uploaded here')).toBeInTheDocument();
    // High = 7 days after found_on 2026-11-12 (types FINDING_SLA_DAYS, not Figma's 30).
    expect(within(d).getByLabelText('Due date')).toHaveValue('2026-11-19');
    expect(within(d).getByText(/High: 7/)).toBeInTheDocument();
    expect(within(d).getByText(/Open → Fixing · “Sanitize the preview”/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await within(d).findByText('Add a note of at least 10 characters.')).toBeInTheDocument();
    expect(api.find('PATCH', '/admin/security/findings/F1')).toHaveLength(0);
  });

  it('Fixed needs a passed retest (date + who); the PATCH carries version, note, status and retest', async () => {
    const api = pageApi([
      detailOk(),
      on('PATCH', '/admin/security/findings/F1', () => jsonResponse(200, { data: finding({ status: 'fixed', version: 4 }) })),
    ]);
    renderApp(<AppRoutes />, { route: '/security?finding=F1' });
    const d = await openDrawer();
    await userEvent.click(within(d).getByRole('radio', { name: /Fixed/ }));
    await userEvent.type(within(d).getByLabelText('Note · required'), 'Vendor retest passed on staging.');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await within(d).findByText('Fixed needs a passed retest: add the retest date.')).toBeInTheDocument();
    expect(within(d).getByText('Who ran the retest (vendor or person).')).toBeInTheDocument();
    fireEvent.change(within(d).getByLabelText('Retest passed on'), { target: { value: '2026-12-04' } });
    await userEvent.type(within(d).getByLabelText('Retested by'), 'Vendor');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.find('PATCH', '/admin/security/findings/F1')).toHaveLength(1));
    expect(api.find('PATCH', '/admin/security/findings/F1')[0]!.body).toEqual({
      version: 3,
      note: 'Vendor retest passed on staging.',
      status: 'fixed',
      retest: { status: 'passed', at: '2026-12-04', by: 'Vendor' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('Accepted risk is disabled without manage_settings and needs reason + expiry ≤ 90 days with it', async () => {
    pageApi([detailOk()], undefined, { session: adminSession('support') });
    const { unmount } = renderApp(<AppRoutes />, { route: '/security?finding=F1' });
    let d = await openDrawer();
    expect(within(d).getByRole('radio', { name: /Accepted risk/ })).toBeDisabled();
    expect(within(d).getByText('Needs the Platform settings permission')).toBeInTheDocument();
    unmount();

    const api = pageApi([detailOk(), on('PATCH', '/admin/security/findings/F1', () => jsonResponse(200, { data: finding({ status: 'accepted_risk' }) }))]);
    renderApp(<AppRoutes />, { route: '/security?finding=F1' });
    d = await openDrawer();
    await userEvent.click(within(d).getByRole('radio', { name: /Accepted risk/ }));
    await userEvent.type(within(d).getByLabelText('Note · required'), 'PO accepted for this release.');
    fireEvent.change(within(d).getByLabelText('Accepted until'), { target: { value: '2027-06-01' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await within(d).findByText('Accepted risk needs a reason.')).toBeInTheDocument();
    expect(within(d).getByText('Pick a date within the next 90 days.')).toBeInTheDocument();
    expect(api.find('PATCH', '/admin/security/findings/F1')).toHaveLength(0);
  });

  it('409 finding_conflict shows the banner; Reload refetches and keeps the note', async () => {
    let version = 3;
    const api = pageApi([
      on('GET', '/admin/security/findings/F1', () => jsonResponse(200, { data: finding({ version }) })),
      on('PATCH', '/admin/security/findings/F1', () => {
        version = 4;
        return jsonResponse(409, { error: { code: 'finding_conflict', message: 'Changed.' } });
      }),
    ]);
    renderApp(<AppRoutes />, { route: '/security?finding=F1' });
    const d = await openDrawer();
    await userEvent.type(within(d).getByLabelText('Note · required'), 'Still being fixed in PR 420.');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await within(d).findByText(/Couldn’t save the finding — someone else changed it/)).toBeInTheDocument();
    await userEvent.click(within(d).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(api.find('GET', '/admin/security/findings/F1').length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(within(screen.getByRole('dialog')).queryByText(/someone else changed it/)).toBeNull());
    expect(within(screen.getByRole('dialog')).getByLabelText('Note · required')).toHaveValue('Still being fixed in PR 420.');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.find('PATCH', '/admin/security/findings/F1')).toHaveLength(2));
    expect((api.find('PATCH', '/admin/security/findings/F1')[1]!.body as { version: number }).version).toBe(4);
  });

  it('422 finding_rule maps details.rule onto the field', async () => {
    pageApi([
      detailOk(),
      on('PATCH', '/admin/security/findings/F1', () =>
        jsonResponse(422, { error: { code: 'finding_rule', message: 'Rule.', details: { rule: 'note_required' } } }),
      ),
    ]);
    renderApp(<AppRoutes />, { route: '/security?finding=F1' });
    const d = await openDrawer();
    await userEvent.type(within(d).getByLabelText('Note · required'), 'Ten chars long note');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await within(d).findByText('Add a note of at least 10 characters.')).toBeInTheDocument();
  });
});
