import type { BackupOverview, HealthComponent, HealthOverview } from '@storeplix/types';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../../App';
import { adminSession, jsonResponse, mockApi, on, renderApp } from '../../test/utils';
import { healthOverview, healthSummary } from '../fixtures';
import { backupOverview, backupRun, backupsComponent, drill, drillSummary, drillsMeta, drillsPage, runsMeta, runsPage } from './fixtures';

// The fixtures derive every time from the moment they are imported, and the runs table prints "Today" / "Yesterday" in
// Asia/Dhaka. Freeze only Date (timers stay real) at 12:00 Dhaka, before the imports run (P9B-QA-S1).
vi.hoisted(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-29T06:00:00Z') }));
afterAll(() => {
  vi.useRealTimers();
});

const summaryOk = on('GET', '/admin/health/summary', () => jsonResponse(200, { data: healthSummary() }));

function overviewWithBackups(status: HealthComponent['status']): HealthOverview {
  const o = healthOverview();
  return {
    ...o,
    groups: o.groups.map((g) => ({
      ...g,
      components: g.components.map((c) => (c.key === 'backups' ? backupsComponent(status) : c)),
    })),
  };
}

const overviewOk = (o: BackupOverview = backupOverview()) => on('GET', '/admin/backups', () => jsonResponse(200, { data: o }));
const runsOk = (data = runsPage, meta = runsMeta()) => on('GET', '/admin/backups/runs', () => jsonResponse(200, { data, meta }));
const drillsOk = (data = drillsPage, meta = drillsMeta()) => on('GET', '/admin/backups/drills', () => jsonResponse(200, { data, meta }));
const drillOk = (d = drill()) => on('GET', `/admin/backups/drills/${d.id}`, () => jsonResponse(200, { data: d }));

function pageApi(extra: Parameters<typeof mockApi>[0] = [], o?: BackupOverview, opts?: Parameters<typeof mockApi>[1]) {
  return mockApi([summaryOk, ...extra, overviewOk(o), runsOk(), drillsOk()], opts);
}

async function heading() {
  return screen.findByRole('heading', { name: 'Backups', level: 1 });
}

/** No button on the page may start a backup, restore, drill or delete (S368). */
function expectNoActionButtons() {
  const names = screen.queryAllByRole('button').map((b) => b.textContent ?? '');
  for (const n of names) expect(n).not.toMatch(/\b(restore now|start|run (a )?(backup|drill)|delete|trigger|backup now)\b/i);
}

describe('Backups card on Integration health (2157:12177, states 2157:12447)', () => {
  it.each([
    ['operational', 'Operational', '14 d', ['8 h ago', '18 s', '11 d ago · passed'], null],
    ['degraded', 'Degraded', '14 d', ['31 h ago', '22 s', '41 d ago · passed'], 'Last backup 31 h ago · Restore drill overdue (41 days)'],
    ['down', 'Down', '9 d', ['8 h ago', '2 h 14 min', '11 d ago · passed'], 'WAL archiving failing · 37 failures in 24 h'],
    ['unknown', 'No data', '—', ['—', '—', '—'], 'No backup report yet'],
  ] as const)('renders the %s state and links to the page', async (status, pill, big, values, note) => {
    mockApi([summaryOk, on('GET', '/admin/health', () => jsonResponse(200, { data: overviewWithBackups(status) }))]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    const link = await screen.findByRole('link', {
      name: `Backups · ${pill} · View backups`,
    });
    expect(link).toHaveAttribute('href', '/integration-health/backups');
    const card = within(link).getByRole('article', { name: 'Backups' });
    expect(card).toHaveAttribute('data-status', status);
    expect(within(card).getByText(pill)).toBeInTheDocument();
    expect(within(card).getAllByText(big)[0]).toHaveClass('text-heading');
    expect(within(card).getByText('PITR window')).toBeInTheDocument();
    const dds = within(card)
      .getAllByRole('definition')
      .map((d) => d.textContent);
    expect(dds).toEqual(values);
    if (note) expect(within(card).getByText(note)).toBeInTheDocument();
    else expect(within(card).queryByText(/·.*failing|overdue/)).toBeNull();
    expect(within(card).getByText(/View backups/)).toBeInTheDocument();
  });

  it('names backups in the Platform services sub-line', async () => {
    mockApi([summaryOk, on('GET', '/admin/health', () => jsonResponse(200, { data: overviewWithBackups('operational') }))]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    const group = await screen.findByRole('region', {
      name: 'Platform services',
    });
    expect(within(group).getByText('9 services · app, data, storage and backups')).toBeInTheDocument();
  });

  it('clicking the card opens the Backups page', async () => {
    pageApi([on('GET', '/admin/health', () => jsonResponse(200, { data: overviewWithBackups('degraded') }))]);
    renderApp(<AppRoutes />, { route: '/integration-health' });
    await userEvent.click(await screen.findByRole('link', { name: /^Backups · Degraded/ }));
    expect(await heading()).toBeInTheDocument();
  });
});

describe('Backups page (2158:11503)', () => {
  it('renders breadcrumb, header, six tiles, notice and policy', async () => {
    pageApi();
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    await heading();
    const crumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(crumb).getByRole('link', { name: 'Integration health' })).toHaveAttribute('href', '/integration-health');
    expect(await screen.findByText('Operational')).toBeInTheDocument();

    const tile = (name: string) => screen.getByRole('region', { name });
    await screen.findByRole('region', { name: 'Recoverable window' });
    expect(within(tile('Recoverable window')).getByText('14 d')).toBeInTheDocument();
    expect(within(tile('Recoverable window')).getByText(/→ .*\(Asia\/Dhaka\)/)).toBeInTheDocument();
    expect(within(tile('Last full backup')).getByText('8 h ago')).toBeInTheDocument();
    expect(within(tile('Last full backup')).getByText(/· 34 min · 18\.4 GB$/)).toBeInTheDocument();
    expect(within(tile('Last differential')).getByText('24 h ago')).toBeInTheDocument();
    expect(within(tile('Last differential')).getByText(/· 6 min · 1\.2 GB$/)).toBeInTheDocument();
    expect(within(tile('WAL archive')).getByText(/^\d+ s ago$/)).toBeInTheDocument();
    expect(within(tile('WAL archive')).getByText('Lag 18 s · 0 failures · 24 h')).toBeInTheDocument();
    expect(within(tile('Repository size')).getByText('96.3 GB')).toBeInTheDocument();
    expect(within(tile('Repository size')).getByText('3 full · 12 differential · WAL 41.7 GB · encrypted')).toBeInTheDocument();
    expect(within(tile('Last restore drill')).getByText('42 min')).toBeInTheDocument();
    expect(within(tile('Last restore drill')).getByText(/· 1 h target · Passed 12\/12$/)).toBeInTheDocument();

    expect(screen.getByText('Restores never start from here')).toBeInTheDocument();
    const policy = screen.getByLabelText('Backup policy');
    for (const text of [
      'Weekly · Sunday 02:00',
      'Daily 02:00 except Sunday',
      'Continuous · archive_timeout 30 s',
      'Asia/Dhaka',
      '14 days',
      'On · repository key',
      's3 · storeplix-backups-prod · ap-southeast-1',
      'Never shown here',
      '≤ 5 min',
      '< 1 h',
      'Monthly · overdue after 35 days',
      'Every 15 min from the backup host',
    ]) {
      expect(within(policy).getByText(text)).toBeInTheDocument();
    }
    expectNoActionButtons();
  });

  it('shows the reasons and the linked incident when degraded, with amber tiles', async () => {
    const o = backupOverview(
      {
        open_incidents: [
          {
            id: 'INC9',
            number: 2420,
            reference: 'INC-2420',
            title: 'Restore drill overdue',
            severity: 'sev3',
            status: 'investigating',
            source: 'alert',
            alert_rule: {
              key: 'restore_drill_overdue',
              name: 'Restore drill',
              component: 'backups',
            },
            components: [{ key: 'backups', name: 'Backups', status: 'degraded' }],
            owner: null,
            started_at: new Date().toISOString(),
            resolved_at: null,
            duration_seconds: 60,
            last_update: null,
            last_update_at: null,
          },
        ],
      },
      {
        status: 'degraded',
        status_reasons: ['Last backup 31 h ago', 'Restore drill overdue (41 days)'],
        last_full: {
          id: 'F',
          label: 'x',
          started_at: new Date(Date.now() - 32 * 3600_000).toISOString(),
          finished_at: new Date(Date.now() - 31 * 3600_000).toISOString(),
          duration_seconds: 1800,
          size_bytes: 1,
        },
        last_differential: null,
        drill_overdue_days: 41,
      },
    );
    pageApi([], o);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const reasons = await screen.findByRole('region', {
      name: 'Backup status reasons',
    });
    expect(
      within(reasons)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Last backup 31 h ago', 'Restore drill overdue (41 days)']);
    expect(within(reasons).getByRole('link', { name: 'View INC-2420' })).toHaveAttribute('href', '/integration-health/incidents/INC9');
    expect(within(screen.getByRole('region', { name: 'Last full backup' })).getByText('31 h ago')).toHaveClass('text-warning');
    expect(within(screen.getByRole('region', { name: 'Last restore drill' })).getByText(/overdue \(41 days\)/)).toHaveClass('text-warning');
  });

  it('shows the loading skeleton until the overview arrives', async () => {
    // Hold the overview response until the skeleton has been seen.
    let release: (r: Response) => void = () => {};
    const pending = new Promise<Response>((r) => (release = r));
    mockApi([summaryOk, (call) => (call.url.pathname === '/api/v1/admin/backups' ? pending : undefined), runsOk(), drillsOk()]);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    expect(await screen.findByRole('status', { name: 'Loading backup status' })).toBeInTheDocument();
    release(jsonResponse(200, { data: backupOverview() }));
    await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading backup status' })).toBeNull());
  });

  it('shows the error state with Try again', async () => {
    let fail = true;
    mockApi([
      summaryOk,
      on('GET', '/admin/backups', () =>
        fail ? jsonResponse(500, { error: { code: 'server_error', message: 'x' } }) : jsonResponse(200, { data: backupOverview() }),
      ),
      runsOk(),
      drillsOk(),
    ]);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Couldn’t load backup status')).toBeInTheDocument();
    fail = false;
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'Recoverable window' })).toBeInTheDocument();
  });

  it('shows “No backups reported yet” when nothing was ever reported, with the runbook path', async () => {
    const api = pageApi([], backupOverview({}, { configured: false, status: 'unknown' }));
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    expect(await screen.findByText('No backups reported yet')).toBeInTheDocument();
    expect(screen.getByText('No data')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Backup runs' })).toBeNull();
    expect(screen.getByLabelText('Backup policy')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Read the runbook' });
    await userEvent.click(buttons[buttons.length - 1]!);
    expect(screen.getByTestId('runbook-path')).toHaveTextContent('docs/deployment/BACKUP-RESTORE.md');
    expect(api.find('GET', '/admin/backups/runs')).toHaveLength(0);
  });

  it('shows the stale banner', async () => {
    pageApi(
      [],
      backupOverview(
        {},
        {
          stale: true,
          reported_at: new Date(Date.now() - 3 * 3600_000).toISOString(),
        },
      ),
    );
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Backup status is stale — the last report arrived 3 h ago (expected every 15 min). Check the backup host and BACKUP_REPORT_TOKEN.',
    );
  });

  it('opens an absolute runbook URL in a new tab', async () => {
    pageApi([], backupOverview({ runbook_url: 'https://docs.example.com/backup-restore' }));
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const link = await screen.findByRole('link', { name: /Read the runbook/ });
    expect(link).toHaveAttribute('href', 'https://docs.example.com/backup-restore');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('is visible to read-only staff with no action buttons', async () => {
    pageApi([drillOk()], undefined, { session: adminSession('read_only') });
    renderApp(<AppRoutes />, {
      route: '/integration-health/backups?drill=DR4',
    });
    await heading();
    await screen.findByRole('dialog');
    expectNoActionButtons();
  });

  it('is gated by view_system_health', async () => {
    const s = adminSession('read_only');
    s.user.permissions = s.user.permissions.filter((p) => p !== 'view_system_health');
    const api = mockApi([summaryOk], { session: s });
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    expect(await screen.findByText('You don’t have access to integration health')).toBeInTheDocument();
    expect(api.find('GET', '/admin/backups')).toHaveLength(0);
  });
});

describe('Backup runs table (2158:11571)', () => {
  it('renders rows, failed pill with error, freed size and the footer', async () => {
    pageApi();
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const table = await screen.findByRole('table', { name: 'Backup runs' });
    await within(table).findByText('20261129-020001F');
    expect(within(table).getByText('Archive check')).toBeInTheDocument();
    expect(within(table).getByText('WAL archive reachable and current')).toBeInTheDocument();
    // Archive check, then the full backup and the expiry (same fixture start); the run of 2 days ago is not "Today".
    expect(
      within(table)
        .getAllByText(/^Today /)
        .map((e) => e.textContent),
    ).toEqual(['Today 11:50', 'Today 03:26', 'Today 03:26']);
    expect(within(table).getByText('−17.9 GB')).toBeInTheDocument();
    // Failed runs show the whole error (P9B-QA-E3).
    expect(within(table).getByText('S3 upload timed out after 3 retries')).not.toHaveClass('truncate');
    expect(within(table).getAllByText('Failed')).toHaveLength(1);
    expect(screen.getByText('Showing 4 of 4 · newest first · times in Asia/Dhaka')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();
  });

  it('filters by kind and status through the API and the URL', async () => {
    const api = mockApi([
      summaryOk,
      overviewOk(),
      drillsOk(),
      on('GET', '/admin/backups/runs', (call) =>
        call.url.searchParams.get('filter[status]') === 'failed'
          ? jsonResponse(200, { data: [], meta: runsMeta({ total: 0 }) })
          : jsonResponse(200, {
              data: [backupRun()],
              meta: runsMeta({ total: 1 }),
            }),
      ),
    ]);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Kind' }), 'full');
    await waitFor(() => expect(api.find('GET', '/admin/backups/runs').some((c) => c.url.searchParams.get('filter[kind]') === 'full')).toBe(true));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Status' }), 'failed');
    expect(await screen.findByText('No runs match these filters')).toBeInTheDocument();
    const last = api.find('GET', '/admin/backups/runs').at(-1)!;
    expect(last.url.searchParams.get('filter[kind]')).toBe('full');
    expect(last.url.searchParams.get('filter[status]')).toBe('failed');
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('Showing 1 of 1 · newest first · times in Asia/Dhaka')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Kind' })).toHaveValue('');
  });

  it('reads filters from the URL', async () => {
    const api = pageApi();
    renderApp(<AppRoutes />, {
      route: '/integration-health/backups?kind=differential&status=failed',
    });
    await screen.findByRole('table', { name: 'Backup runs' });
    await waitFor(() => expect(api.find('GET', '/admin/backups/runs').length).toBeGreaterThan(0));
    const call = api.find('GET', '/admin/backups/runs')[0]!;
    expect(call.url.searchParams.get('filter[kind]')).toBe('differential');
    expect(call.url.searchParams.get('filter[status]')).toBe('failed');
  });

  it('loads more with the cursor', async () => {
    const api = mockApi([
      summaryOk,
      overviewOk(),
      drillsOk(),
      on('GET', '/admin/backups/runs', (call) =>
        call.url.searchParams.get('cursor') === 'c2'
          ? jsonResponse(200, {
              data: [backupRun({ id: 'RUN9', label: '20261101-020001F' })],
              meta: runsMeta({ total: 5 }),
            })
          : jsonResponse(200, {
              data: runsPage,
              meta: runsMeta({ total: 5, next_cursor: 'c2' }),
            }),
      ),
    ]);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    expect(await screen.findByText('Showing 4 of 5 · newest first · times in Asia/Dhaka')).toBeInTheDocument();
    const section = screen.getByRole('region', { name: 'Backup runs' });
    await userEvent.click(within(section).getByRole('button', { name: /Load more/ }));
    expect(await screen.findByText('20261101-020001F')).toBeInTheDocument();
    expect(screen.getByText('Showing 5 of 5 · newest first · times in Asia/Dhaka')).toBeInTheDocument();
    expect(api.find('GET', '/admin/backups/runs').some((c) => c.url.searchParams.get('cursor') === 'c2')).toBe(true);
  });
});

describe('Restore drills table (2158:12014)', () => {
  it('renders rows with RESULT last and the amber over-target duration', async () => {
    pageApi();
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const table = await screen.findByRole('table', { name: 'Restore drills' });
    await within(table).findByText('DRILL-0004 · scratch host drill-01');
    const headers = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent?.toLowerCase());
    expect(headers.at(-1)).toBe('result');
    expect(within(table).getByText('1 h 08 min')).toHaveClass('text-warning');
    expect(within(table).getAllByText('42 min')[0]).not.toHaveClass('text-warning');
    expect(within(table).getByText('11/12')).toBeInTheDocument();
    expect(within(table).getByText('Nusrat Jahan')).toBeInTheDocument();
    expect(within(table).getAllByText('Passed')).toHaveLength(2);
    expect(within(table).getAllByText('Failed')).toHaveLength(1);
    expect(screen.getByText(/^Showing 3 of 3 · newest first · amber duration = over the 1 h target/)).toBeInTheDocument();
  });

  it('shows “No restore drills yet” with the runbook', async () => {
    mockApi([summaryOk, overviewOk(backupOverview({}, { last_drill: null })), runsOk(), drillsOk([], drillsMeta({ total: 0 }))]);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const section = await screen.findByRole('region', {
      name: 'Restore drills',
    });
    expect(await within(section).findByText('No restore drills yet')).toBeInTheDocument();
    expect(within(section).getByText(/Run the first drill — docs\/deployment\/BACKUP-RESTORE\.md/)).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: 'Read the runbook' })).toBeInTheDocument();
  });

  it('loads more drills with the cursor', async () => {
    mockApi([
      summaryOk,
      overviewOk(),
      runsOk(),
      on('GET', '/admin/backups/drills', (call) =>
        call.url.searchParams.get('cursor') === 'd2'
          ? jsonResponse(200, {
              data: [drillSummary({ number: 1 })],
              meta: drillsMeta({ total: 4 }),
            })
          : jsonResponse(200, {
              data: drillsPage,
              meta: drillsMeta({ total: 4, next_cursor: 'd2' }),
            }),
      ),
    ]);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const section = await screen.findByRole('region', {
      name: 'Restore drills',
    });
    await userEvent.click(await within(section).findByRole('button', { name: /Load more/ }));
    expect(await within(section).findByText('DRILL-0001 · scratch host drill-01')).toBeInTheDocument();
  });

  it('a row opens the drawer and Close removes ?drill', async () => {
    pageApi([drillOk()]);
    renderApp(<AppRoutes />, { route: '/integration-health/backups' });
    const table = await screen.findByRole('table', { name: 'Restore drills' });
    await userEvent.click(await within(table).findByText('DRILL-0004 · scratch host drill-01'));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Passed')).toBeInTheDocument();
    const close = within(dialog)
      .getAllByRole('button', { name: 'Close' })
      .find((b) => b.textContent === 'Close')!;
    await userEvent.click(close);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Restore drill drawer (2159:12259 / 2159:12908)', () => {
  it('deep link ?drill= renders the passed drill', async () => {
    pageApi([drillOk()]);
    renderApp(<AppRoutes />, {
      route: '/integration-health/backups?drill=DR4',
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/^Restore drill · \d+ \w+ \d{4}$/)).toBeInTheDocument();
    expect(within(dialog).getByText('DRILL-0004 · run by Tanvir Hasan · scratch host drill-01')).toBeInTheDocument();
    const facts = within(dialog).getByRole('region', { name: 'Drill' });
    expect(within(facts).getByText(/\(Asia\/Dhaka\)$/)).toBeInTheDocument();
    expect(within(facts).getByText('20261115-020001F_20261117-020002D · differential + WAL')).toBeInTheDocument();
    expect(within(facts).getByText('drill-01 · scratch, destroyed after the drill')).toBeInTheDocument();
    const durations = within(dialog).getByRole('region', { name: 'Durations' });
    expect(within(durations).getByText('18 min')).toBeInTheDocument();
    expect(within(durations).getByText('9 min')).toBeInTheDocument();
    expect(within(durations).getByText('15 min')).toBeInTheDocument();
    expect(within(durations).getByText('42 min · target under 1 h')).toHaveClass('text-success');
    const checks = within(dialog).getByRole('region', { name: 'Checks' });
    expect(within(checks).getByText('Checks · 12/12 passed')).toBeInTheDocument();
    expect(within(checks).getAllByRole('listitem')).toHaveLength(12);
    expect(within(checks).getByText('Migrations current · 142 of 142')).toBeInTheDocument();
    expect(within(checks).queryByLabelText('Failed')).toBeNull();
    expect(within(dialog).getByText(/Clean run\. WAL replay took 9 min\./)).toBeInTheDocument();
    expect(within(dialog).getByText('Report from infrastructure/backup/restore-drill.sh')).toBeInTheDocument();
    expect(within(dialog).getByText('Drill report · DRILL-0004')).toBeInTheDocument();
  });

  it('renders the failed variant with the failing check in danger', async () => {
    const failed = drill({ id: 'DR2', number: 2, reference: 'DRILL-0002', run_by: 'Nusrat Jahan' }, 'row_counts_sane');
    pageApi([drillOk(failed)]);
    renderApp(<AppRoutes />, {
      route: '/integration-health/backups?drill=DR2',
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Failed')).toBeInTheDocument();
    const checks = within(dialog).getByRole('region', { name: 'Checks' });
    expect(within(checks).getByText('Checks · 11/12 passed · 1 failed')).toBeInTheDocument();
    const row = within(checks).getByText('Row counts sane · orders 12% below source at target time').closest('li')!;
    expect(row).toHaveClass('text-danger');
    expect(within(row).getByLabelText('Failed')).toBeInTheDocument();
  });

  it('renders the over-target total in amber', async () => {
    const slow = drill({
      durations: {
        restore_seconds: 1800,
        wal_replay_seconds: 1200,
        verify_seconds: 900,
        total_seconds: 68 * 60,
      },
    });
    pageApi([drillOk(slow)]);
    renderApp(<AppRoutes />, {
      route: '/integration-health/backups?drill=DR4',
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('1 h 08 min · over the 1 h target')).toHaveClass('text-warning');
  });

  it('renders notes as plain text, never HTML', async () => {
    pageApi([drillOk(drill({ notes: '<img src=x onerror=alert(1)><b>bold</b>' }))]);
    renderApp(<AppRoutes />, {
      route: '/integration-health/backups?drill=DR4',
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('<img src=x onerror=alert(1)><b>bold</b>')).toBeInTheDocument();
    expect(dialog.querySelector('img')).toBeNull();
    expect(dialog.querySelector('b')).toBeNull();
  });

  it('shows an error for an unknown drill id', async () => {
    pageApi([
      on('GET', '/admin/backups/drills/NOPE', () =>
        jsonResponse(404, {
          error: { code: 'not_found', message: 'Not found.' },
        }),
      ),
    ]);
    renderApp(<AppRoutes />, {
      route: '/integration-health/backups?drill=NOPE',
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('We couldn’t load this drill')).toBeInTheDocument();
  });
});
