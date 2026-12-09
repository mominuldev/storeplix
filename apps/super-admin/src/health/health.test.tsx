import type { HealthSummary, Incident, PlatformRole } from '@storeplix/types';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '../App';
import { adminSession, jsonResponse, mockApi, on, renderApp } from '../test/utils';
import { degradedSummary, healthOverview, healthSummary, incident, incidentMetrics, incidentSummary, listMeta } from './fixtures';
import { toDhakaInput } from './format';

const overview81 = {
  tenants: { total: 1, active: 1, suspended: 0, new_this_month: 0 },
  subscriptions: { paying: 0, trialing: 0, past_due: 0, free: 1 },
  past_due: { count: 0, amount: 0 },
  domains: { failing: 0, pending: 0 },
  active_impersonations: 0,
  newest_tenants: [],
};
const dashboardOk = on('GET', '/admin/overview', () => jsonResponse(200, { data: overview81 }));
const summaryOk = (s: HealthSummary) => on('GET', '/admin/health/summary', () => jsonResponse(200, { data: s }));
const session = (role: PlatformRole) => ({ session: adminSession(role) });

async function statusLine() {
  const nav = await screen.findByRole('complementary', { name: 'Platform navigation' });
  return within(nav).getByRole('link', { name: /^Production ·/ });
}

describe('sidebar status line and nav badge (2154:11498)', () => {
  it.each([
    ['all systems normal', healthSummary(), 'bg-success'],
    ['1 degraded', degradedSummary(), 'bg-warning'],
    ['2 down', healthSummary({ overall_status: 'down', counts: { operational: 17, degraded: 1, down: 2, unknown: 0 } }), 'bg-danger'],
    ['status unknown', healthSummary({ stale: true }), 'bg-text-muted'],
  ])('shows “Production · %s”', async (text, summary, dot) => {
    mockApi([dashboardOk, summaryOk(summary)]);
    renderApp(<AppRoutes />, { route: '/' });
    await waitFor(async () => expect(await statusLine()).toHaveTextContent(`Production · ${text}`), { timeout: 5000 });
    const link = await statusLine();
    expect(link).toHaveAttribute('href', '/integration-health');
    expect(within(link).getByTestId('health-dot')).toHaveClass(dot);
  });

  it('falls back to “status unknown” when the summary fails', async () => {
    mockApi([dashboardOk, on('GET', '/admin/health/summary', () => jsonResponse(500, { error: { code: 'server_error', message: 'x' } }))]);
    renderApp(<AppRoutes />, { route: '/' });
    await waitFor(async () => expect(await statusLine()).toHaveTextContent('Production · status unknown'), { timeout: 5000 });
  });

  it('shows Integration health for every role with the open-incidents badge', async () => {
    for (const role of ['super_admin', 'billing', 'support', 'read_only'] as const) {
      mockApi([dashboardOk, summaryOk(degradedSummary({ open_incidents_count: 3 }))], session(role));
      const view = renderApp(<AppRoutes />, { route: '/' });
      const nav = await screen.findByRole('navigation');
      const item = await within(nav).findByRole('link', { name: /Integration health/ });
      expect(item).toHaveAttribute('href', '/integration-health');
      await waitFor(() => expect(item).toHaveTextContent('3'));
      expect(item).toHaveTextContent(/open incidents\s*3/);
      view.unmount();
    }
  });
});

describe('dashboard card (2154:11511)', () => {
  it('lists highlights in API order with the degraded value and links to /integration-health', async () => {
    mockApi([dashboardOk, summaryOk(degradedSummary())]);
    renderApp(<AppRoutes />, { route: '/' });
    const card = await screen.findByRole('link', { name: 'Integration health · last 24 h' });
    expect(card).toHaveAttribute('href', '/integration-health');
    const rows = await within(card).findAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual(['Pathao97.4% · slow', 'API99.99%', 'Steadfast99.98%']);
    expect(within(rows[0]!).getByText('97.4% · slow')).toHaveClass('text-warning');
  });
});

describe('Integration health page (2149:10653)', () => {
  const overviewFor = (o = healthOverview()) => on('GET', '/admin/health', () => jsonResponse(200, { data: o }));

  it('renders groups, card states, queues, alert rules and recent incidents', async () => {
    const o = healthOverview({ summary: degradedSummary() }, { pathao: 'degraded', redis: 'down', nagad: 'unknown' });
    mockApi([summaryOk(o.summary), overviewFor(o)]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    expect(await screen.findByRole('heading', { name: 'Integration health', level: 1 })).toBeInTheDocument();
    await screen.findByRole('region', { name: 'Couriers' });
    for (const g of ['Platform services', 'Couriers', 'Payment gateways', 'Messaging, feeds & services']) {
      expect(screen.getByRole('region', { name: g })).toBeInTheDocument();
    }
    const pathao = screen.getByRole('article', { name: 'Pathao' });
    expect(pathao).toHaveClass('border-warning');
    expect(within(pathao).getByText('Degraded')).toBeInTheDocument();
    expect(within(pathao).getByText('Pathao reason')).toBeInTheDocument();
    expect(within(pathao).getByText('97.4%')).toBeInTheDocument();
    expect(within(pathao).getByText('Merchants connected')).toBeInTheDocument();
    const redis = screen.getByRole('article', { name: 'Redis' });
    expect(redis).toHaveClass('border-danger');
    expect(within(redis).getByText('Down')).toBeInTheDocument();
    const nagad = screen.getByRole('article', { name: 'Nagad' });
    expect(within(nagad).getByText('No data')).toBeInTheDocument();
    expect(within(nagad).getByText('—')).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'API' })).getByText('Operational')).toBeInTheDocument();

    // Banner: worst + counts + View incident.
    const banner = screen.getByRole('region', { name: 'Platform status' });
    expect(within(banner).getByText('Partially degraded · Pathao')).toBeInTheDocument();
    expect(within(banner).getByText('1 degraded')).toBeInTheDocument();
    expect(within(banner).getByRole('link', { name: 'View incident' })).toHaveAttribute('href', '/integration-health/incidents/INC1');

    // Queues: amber near, red over 5 min; header pill.
    const queues = screen.getByRole('table', { name: 'Queue workers' });
    const tracking = within(queues).getByText('tracking').closest('tr')!;
    expect(tracking).toHaveAttribute('data-state', 'over_threshold');
    expect(within(tracking).getByText('18 min')).toHaveClass('text-danger');
    expect(within(within(queues).getByText('webhooks-out').closest('tr')!).getByText('4 min')).toHaveClass('text-warning');
    expect(screen.getByText('1 over 5 min')).toBeInTheDocument();
    expect(screen.getByText(/Failed jobs · 24 h: 23/)).toBeInTheDocument();

    // Alert rules incl. No data; Sentry link in a new tab; Grafana hidden (null).
    const rules = screen.getByRole('list', { name: 'Alert rules' });
    expect(within(rules).getByText('Firing · tracking')).toBeInTheDocument();
    expect(within(rules).getByText('No data')).toBeInTheDocument();
    expect(within(rules).getAllByText('OK')).toHaveLength(5);
    const sentry = screen.getByRole('link', { name: 'Open Sentry' });
    expect(sentry).toHaveAttribute('target', '_blank');
    expect(sentry).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('link', { name: 'Open Grafana' })).toBeNull();

    // Recent incidents + stats.
    const recent = screen.getByRole('list', { name: 'Recent incidents' });
    expect(within(recent).getByRole('link', { name: /Pathao API latency degraded/ })).toHaveAttribute('href', '/integration-health/incidents/INC1');
    expect(screen.getByRole('link', { name: /Full history/ })).toHaveAttribute('href', '/integration-health/incidents');
    expect(screen.getByText('99.87%')).toBeInTheDocument();
  });

  it('range tabs request the range', async () => {
    const api = mockApi([summaryOk(healthSummary()), overviewFor()]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    await screen.findByRole('region', { name: 'Couriers' });
    expect(api.find('GET', '/admin/health').at(-1)!.url.searchParams.get('range')).toBe('24h');
    await userEvent.click(screen.getByRole('tab', { name: '7 days' }));
    await waitFor(() => expect(api.find('GET', '/admin/health').at(-1)!.url.searchParams.get('range')).toBe('7d'));
    expect(screen.getByRole('tab', { name: '7 days' })).toHaveAttribute('aria-selected', 'true');
  });

  it('shows the stale banner and hides Open incident without manage_incidents', async () => {
    const o = healthOverview({ summary: healthSummary({ stale: true }) });
    mockApi([summaryOk(o.summary), overviewFor(o)], session('read_only'));
    renderApp(<AppRoutes />, { route: '/integration-health' });
    expect(await screen.findByText(/Health data is delayed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open incident' })).toBeNull();
  });

  it('error state with Try again, then no-checks-yet state', async () => {
    let fail = true;
    mockApi([
      summaryOk(healthSummary()),
      on('GET', '/admin/health', () =>
        fail ? jsonResponse(503, { error: { code: 'server_error', message: 'down' } }) : jsonResponse(200, { data: healthOverview({ summary: healthSummary({ checked_at: null, overall_status: 'unknown' }) }) }),
      ),
    ]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    expect(await screen.findByText('Couldn’t load health data')).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No health checks yet')).toBeInTheDocument();
  });

  it('shows the loading skeleton first', async () => {
    mockApi([summaryOk(healthSummary()), on('GET', '/admin/health', () => new Promise<Response>(() => undefined) as unknown as Response)]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    expect(await screen.findByRole('status', { name: 'Loading health data' })).toBeInTheDocument();
  });

  it('Open incident: validation, payload and navigation to the new incident', async () => {
    const created = incident({ id: 'INC9', reference: 'INC-2412', status: 'investigating' });
    const api = mockApi([
      summaryOk(healthSummary()),
      overviewFor(),
      on('POST', '/admin/incidents', () => jsonResponse(201, { data: created })),
      on('GET', '/admin/incidents/INC9', () => jsonResponse(200, { data: created })),
      on('GET', '/admin/incidents/INC9/metrics', () => jsonResponse(200, { data: incidentMetrics() })),
    ]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    await userEvent.click(await screen.findByRole('button', { name: 'Open incident' }));
    const dialog = await screen.findByRole('dialog', { name: 'Open incident' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open incident' }));
    expect(within(dialog).getByText('Give it a title of at least 5 characters.')).toBeInTheDocument();
    expect(within(dialog).getByText('Choose a severity.')).toBeInTheDocument();
    expect(within(dialog).getByText('Pick at least one affected component.')).toBeInTheDocument();
    expect(within(dialog).getByText('The first update needs at least 10 characters.')).toBeInTheDocument();
    expect(api.find('POST', '/admin/incidents')).toHaveLength(0);

    await userEvent.type(within(dialog).getByLabelText('Title'), 'Pathao API latency degraded');
    await userEvent.click(within(dialog).getByRole('radio', { name: /SEV-2 · Partial/ }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Affected components' }));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Pathao' }));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Queue · tracking' }));
    await userEvent.click(within(dialog).getByRole('radio', { name: /Identified/ }));
    await userEvent.type(within(dialog).getByLabelText('First update'), 'Pathao booking calls time out.');
    expect(within(dialog).getByText('You · Sadia Ahmed')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open incident' }));
    await waitFor(() => expect(api.find('POST', '/admin/incidents')).toHaveLength(1));
    expect(api.find('POST', '/admin/incidents')[0]!.body).toEqual({
      title: 'Pathao API latency degraded',
      severity: 'sev2',
      components: ['pathao', 'queue:tracking'],
      status: 'identified',
      body: 'Pathao booking calls time out.',
    });
    // Navigation + two fetches: the default 1 s findBy wait flaked on loaded CI runners.
    expect(await screen.findByRole('heading', { name: 'Pathao API latency degraded', level: 1 }, { timeout: 5_000 })).toBeInTheDocument();
  }, 20_000);
});

describe('Incidents list (2152:11027)', () => {
  it('stat tiles, filters, Load more and row navigation', async () => {
    const api = mockApi([
      summaryOk(healthSummary()),
      on('GET', '/admin/incidents', (c) => {
        if (c.url.searchParams.get('cursor') === 'C2')
          return jsonResponse(200, { data: [incidentSummary({ id: 'INC0', reference: 'INC-2405', title: 'Custom domain SSL issuing slowly', status: 'resolved', owner: null })], meta: listMeta() });
        return jsonResponse(200, { data: [incidentSummary()], meta: listMeta({ next_cursor: 'C2' }) });
      }),
    ]);
    renderApp(<AppRoutes />, { route: '/integration-health/incidents' });
    const table = await screen.findByRole('table', { name: 'Incidents' });
    expect(await within(table).findByText('Pathao API latency degraded')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Incidents · 30 days' })).getByText('2 SEV-1 · 3 SEV-2 · 2 SEV-3')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Mean time to resolve' })).getByText('25 min')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'All · 7' })).toHaveAttribute('aria-selected', 'true');

    await userEvent.click(screen.getByRole('button', { name: /Load more/ }));
    expect(await within(table).findByText('Custom domain SSL issuing slowly')).toBeInTheDocument();
    expect(within(table).getByText('System')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Ongoing · 1' }));
    await waitFor(() => expect(api.find('GET', '/admin/incidents').at(-1)!.url.searchParams.get('filter[status]')).toBe('ongoing'));
    await userEvent.click(screen.getByRole('tab', { name: 'SEV-1' }));
    await waitFor(() => expect(api.find('GET', '/admin/incidents').at(-1)!.url.searchParams.get('filter[severity]')).toBe('sev1'));
    expect(api.find('GET', '/admin/incidents').at(-1)!.url.searchParams.get('filter[status]')).toBe('ongoing');
  });

  it('filters with no results offer Clear filters; empty list offers Open incident only with manage_incidents', async () => {
    const api = mockApi([summaryOk(healthSummary()), on('GET', '/admin/incidents', () => jsonResponse(200, { data: [], meta: listMeta({ counts: { all: 0, ongoing: 0, resolved: 0 } }) }))]);
    renderApp(<AppRoutes />, { route: '/integration-health/incidents?severity=sev1' });
    expect(await screen.findByText('No SEV-1 incidents')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('No incidents yet')).toBeInTheDocument();
    expect(api.find('GET', '/admin/incidents').at(-1)!.url.searchParams.get('filter[severity]')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Open incident' })).toHaveLength(2);
  });

  it('read-only staff see no Open incident button', async () => {
    mockApi([summaryOk(healthSummary()), on('GET', '/admin/incidents', () => jsonResponse(200, { data: [], meta: listMeta() }))], session('read_only'));
    renderApp(<AppRoutes />, { route: '/integration-health/incidents' });
    expect(await screen.findByText('No incidents yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open incident' })).toBeNull();
  });
});

describe('Incident detail (2151:11595)', () => {
  function detail(i: Incident = incident(), extra: Parameters<typeof mockApi>[0] = [], role: PlatformRole = 'super_admin') {
    let current = i;
    const api = mockApi(
      [
        summaryOk(degradedSummary()),
        ...extra,
        on('GET', '/admin/incidents/INC1', () => jsonResponse(200, { data: current })),
        on('GET', '/admin/incidents/INC1/metrics', () => jsonResponse(200, { data: incidentMetrics() })),
        on('GET', '/admin/incidents/owners', () =>
          jsonResponse(200, {
            data: [
              { user: { id: 'U1', name: 'Sadia Ahmed' }, platform_role: 'super_admin', is_you: true },
              { user: { id: 'U2', name: 'Tanvir Hasan' }, platform_role: 'support', is_you: false },
            ],
          }),
        ),
      ],
      session(role),
    );
    renderApp(<AppRoutes />, { route: '/integration-health/incidents/INC1' });
    return { api, set: (next: Incident) => (current = next) };
  }

  it('header, stepper, tiles, charts, timeline (newest first, plain text) and details', async () => {
    detail();
    expect(await screen.findByRole('heading', { name: 'Pathao API latency degraded', level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/INC-2411 · Pathao, Queue · tracking · Opened by alert “Provider health”/)).toBeInTheDocument();
    const stepper = screen.getByRole('list', { name: 'Incident status' });
    expect(within(stepper).getByText('Identified').closest('li')).toHaveAttribute('aria-current', 'step');
    expect(within(stepper).getByText(/^Done · .* · System$/)).toBeInTheDocument();
    expect(screen.getByText('Time to identify 25 min')).toBeInTheDocument();
    expect(await within(screen.getByRole('region', { name: 'p95 latency' })).findByText('Normal 600 ms · 7× slower')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Error rate' })).getByText('Alert threshold 1%')).toBeInTheDocument();
    expect(await screen.findByRole('table', { name: 'Pathao p95 latency' })).toBeInTheDocument();
    const timeline = screen.getByRole('list', { name: 'Timeline' });
    const entries = within(timeline).getAllByRole('listitem');
    expect(entries[0]).toHaveTextContent('Nusrat Jahan');
    expect(entries[2]).toHaveTextContent('System');
    // Bodies are plain text (S355): markup shows literally.
    expect(within(timeline).getByText('<b>12 tickets</b> mention late bookings.')).toBeInTheDocument();
    expect(timeline.querySelector('b')).toBeNull();
    expect(screen.getByRole('button', { name: 'Resolve incident' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Post update' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit details' })).toBeInTheDocument();
  });

  it('read-only staff see no action buttons and no note box', async () => {
    detail(incident({ can: { update: false, resolve: false, note: false, edit: false } }), [], 'read_only');
    await screen.findByRole('heading', { name: 'Pathao API latency degraded', level: 1 });
    for (const name of ['Resolve incident', 'Post update', 'Edit details', 'Post note']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('resolved incidents hide Resolve / Post update but keep notes', async () => {
    detail(incident({ status: 'resolved', resolved_at: new Date().toISOString(), cause: 'provider', can: { update: false, resolve: false, note: true, edit: false } }));
    await screen.findByRole('heading', { name: 'Pathao API latency degraded', level: 1 });
    expect(screen.queryByRole('button', { name: 'Post update' })).toBeNull();
    expect(screen.getByText('Provider issue')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Add an internal note/)).toBeInTheDocument();
  });

  it('Post update: validation, keep-status sends null, a status change sends it', async () => {
    const updated = incident({ status: 'monitoring', revision: 4 });
    const { api } = detail(incident(), [on('POST', '/admin/incidents/INC1/updates', () => jsonResponse(200, { data: updated }))]);
    await userEvent.click(await screen.findByRole('button', { name: 'Post update' }));
    let dialog = await screen.findByRole('dialog', { name: 'Post update' });
    expect(within(dialog).getByRole('radio', { name: /Keep as Identified/ })).toBeChecked();
    expect(within(dialog).getByText('Stays Identified')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Post update' }));
    expect(within(dialog).getByText('Update needs at least 10 characters.')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Update'), 'Still waiting on Pathao.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Post update' }));
    await waitFor(() => expect(api.find('POST', '/admin/incidents/INC1/updates')).toHaveLength(1));
    expect(api.find('POST', '/admin/incidents/INC1/updates')[0]!.body).toEqual({ revision: 3, status: null, body: 'Still waiting on Pathao.' });
    expect(await screen.findByText('Update posted. INC-2411 is now Monitoring.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Post update' }));
    dialog = await screen.findByRole('dialog', { name: 'Post update' });
    await userEvent.click(within(dialog).getByRole('radio', { name: /Investigating/ }));
    expect(within(dialog).getByText('Monitoring → Investigating')).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText('Update'), 'Errors came back, re-investigating.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Post update' }));
    await waitFor(() => expect(api.find('POST', '/admin/incidents/INC1/updates')).toHaveLength(2));
    expect(api.find('POST', '/admin/incidents/INC1/updates')[1]!.body).toEqual({ revision: 4, status: 'investigating', body: 'Errors came back, re-investigating.' });
  });

  it('409 incident_conflict keeps the text and Reload refetches with the new revision', async () => {
    let calls = 0;
    const ctx = detail(incident(), [
      on('POST', '/admin/incidents/INC1/updates', () => {
        calls += 1;
        return calls === 1
          ? jsonResponse(409, { error: { code: 'incident_conflict', message: 'Stale revision.' } })
          : jsonResponse(200, { data: incident({ revision: 6 }) });
      }),
    ]);
    await userEvent.click(await screen.findByRole('button', { name: 'Post update' }));
    const dialog = await screen.findByRole('dialog', { name: 'Post update' });
    await userEvent.type(within(dialog).getByLabelText('Update'), 'Pathao deployed a fix.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Post update' }));
    expect(await within(dialog).findByText('Couldn’t post the update')).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Update')).toHaveValue('Pathao deployed a fix.');
    ctx.set(incident({ revision: 5 }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(within(dialog).queryByText('Couldn’t post the update')).toBeNull());
    await userEvent.click(within(dialog).getByRole('button', { name: 'Post update' }));
    await waitFor(() => expect(ctx.api.find('POST', '/admin/incidents/INC1/updates')).toHaveLength(2));
    expect(ctx.api.find('POST', '/admin/incidents/INC1/updates')[1]!.body).toMatchObject({ revision: 5 });
  });

  it('Resolve: impact-ended bounds, cause and summary required, then payload', async () => {
    const { api } = detail(incident(), [
      on('POST', '/admin/incidents/INC1/resolve', () => jsonResponse(200, { data: incident({ status: 'resolved', can: { update: false, resolve: false, note: true, edit: false } }) })),
    ]);
    await userEvent.click(await screen.findByRole('button', { name: 'Resolve incident' }));
    const dialog = await screen.findByRole('dialog', { name: 'Resolve INC-2411' });
    const ended = within(dialog).getByLabelText('Impact ended at');
    fireEvent.change(ended, { target: { value: toDhakaInput(new Date(Date.now() - 5 * 3600_000)) } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resolve incident' }));
    expect(within(dialog).getByText(/Can’t be before the start/)).toBeInTheDocument();
    expect(within(dialog).getByText('Choose a cause.')).toBeInTheDocument();
    expect(within(dialog).getByText('The resolution summary needs at least 10 characters.')).toBeInTheDocument();
    fireEvent.change(ended, { target: { value: toDhakaInput(new Date(Date.now() + 3 * 3600_000)) } });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resolve incident' }));
    expect(within(dialog).getByText('Can’t be in the future.')).toBeInTheDocument();

    const endedAt = new Date(Date.now() - 10 * 60_000);
    fireEvent.change(ended, { target: { value: toDhakaInput(endedAt) } });
    await userEvent.click(within(dialog).getByRole('radio', { name: /Provider issue/ }));
    await userEvent.type(within(dialog).getByLabelText('Resolution summary'), 'Pathao fixed their booking API.');
    expect(within(dialog).getByText('Identified → Resolved')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Resolve incident' }));
    await waitFor(() => expect(api.find('POST', '/admin/incidents/INC1/resolve')).toHaveLength(1));
    const body = api.find('POST', '/admin/incidents/INC1/resolve')[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({ revision: 3, cause: 'provider', summary: 'Pathao fixed their booking API.' });
    expect(Math.abs(new Date(body.impact_ended_at as string).getTime() - endedAt.getTime())).toBeLessThan(60_000);
    expect(await screen.findByText('INC-2411 resolved.')).toBeInTheDocument();
  });

  it('Edit details: owner list, payload and 422 incident_owner_invalid', async () => {
    let n = 0;
    const { api } = detail(incident(), [
      on('PATCH', '/admin/incidents/INC1', () => {
        n += 1;
        return n === 1
          ? jsonResponse(422, { error: { code: 'incident_owner_invalid', message: 'Owner invalid.' } })
          : jsonResponse(200, { data: incident({ owner: { id: 'U1', name: 'Sadia Ahmed' }, revision: 4 }) });
      }),
    ]);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit details' });
    expect(within(dialog).queryByLabelText('First update')).toBeNull();
    const owner = within(dialog).getByLabelText('Owner');
    await within(dialog).findByRole('option', { name: 'You · Sadia Ahmed' });
    await userEvent.selectOptions(owner, 'U1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save details' }));
    expect(await within(dialog).findByText(/can’t own incidents/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(api.find('PATCH', '/admin/incidents/INC1')).toHaveLength(2));
    expect(api.find('PATCH', '/admin/incidents/INC1')[1]!.body).toEqual({
      revision: 3,
      title: 'Pathao API latency degraded',
      severity: 'sev2',
      components: ['pathao', 'queue:tracking'],
      owner_id: 'U1',
    });
    expect(await screen.findByText('Details saved.')).toBeInTheDocument();
  });

  it('posts an internal note', async () => {
    const withNote = incident({
      updates: [...incident().updates, { id: 'UP9', kind: 'note', status: 'identified', body: 'Pinged Pathao again.', author: { id: 'U1', name: 'Sadia Ahmed', platform_role: 'super_admin' }, created_at: new Date().toISOString() }],
    });
    const { api } = detail(incident(), [on('POST', '/admin/incidents/INC1/notes', () => jsonResponse(201, { data: withNote }))]);
    const box = await screen.findByPlaceholderText(/Add an internal note/);
    expect(screen.getByRole('button', { name: 'Post note' })).toBeDisabled();
    await userEvent.type(box, 'Pinged Pathao again.');
    await userEvent.click(screen.getByRole('button', { name: 'Post note' }));
    await waitFor(() => expect(api.find('POST', '/admin/incidents/INC1/notes')[0]?.body).toEqual({ body: 'Pinged Pathao again.' }));
    expect(await within(screen.getByRole('list', { name: 'Timeline' })).findByText('Pinged Pathao again.')).toBeInTheDocument();
    expect(box).toHaveValue('');
  });

  it('404 shows the missing state', async () => {
    mockApi([summaryOk(healthSummary())]);
    renderApp(<AppRoutes />, { route: '/integration-health/incidents/NOPE' });
    expect(await screen.findByText('This incident doesn’t exist')).toBeInTheDocument();
  });
});
