import type { AuditChainSummary } from '@storeplix/types';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from '../App';
import { auditEntry, chainSummary, verification } from '../security/fixtures';
import { adminSession, cursorList, jsonResponse, mockApi, on, renderApp } from '../test/utils';
import { AuditTable } from './AuditTable';

afterEach(() => {
  vi.useRealTimers();
});

const chainOk = (s: AuditChainSummary) => on('GET', '/admin/audit-logs/chain', () => jsonResponse(200, { data: s }));
const listOk = (rows = [auditEntry('E1'), auditEntry('E2', { chain: { status: 'pending', chain_key: null, seq: null, hash: null, prev_hash: null }, changes: [] })]) =>
  on('GET', '/admin/audit-logs', () => cursorList(rows));

const banner = () => screen.findByLabelText('Audit chain', { selector: 'section' });

describe('audit chain banner (2169:13359 – 2169:13383)', () => {
  it.each([
    ['never_verified', /Audit chain not verified yet · the first check runs .*, or press Verify chain\./, 'Not verified'],
    ['intact', /Chain intact · verified .* · 1,284,553 entries · next check/, 'Chain intact'],
    ['verifying', /Verifying the chain… 812,400 of 1,284,553 entries \(63%\)\. You can leave this page\./, 'Verifying 63%'],
    ['failed', /Couldn’t finish the chain check \(timed out at entry 640,112\)\. Nothing was changed — try again or check the queue\./, 'Check failed'],
  ] as const)('%s', async (status, text, pill) => {
    mockApi([chainOk(chainSummary(status)), listOk()]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    const b = await banner();
    expect(b).toHaveAttribute('data-state', status);
    expect(within(b).getByText(text)).toBeInTheDocument();
    expect(within(b).getByTestId('chain-pill')).toHaveTextContent(pill);
    if (status === 'verifying') expect(within(b).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '63');
  });

  it('broken: banner names the entry; Show entry expands and scrolls to the tinted row with stored vs recomputed hashes', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const broken = auditEntry('E_BROKEN', {
      action: 'platform.feature_flag_changed',
      chain: { status: 'broken', chain_key: 'platform', seq: 1_284_102, hash: 'a'.repeat(64), prev_hash: 'c'.repeat(64) },
    });
    mockApi([chainOk(chainSummary('broken')), listOk([auditEntry('E1'), broken])]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    const b = await banner();
    expect(within(b).getByText('Chain broken at entry #1,284,102')).toBeInTheDocument();
    expect(within(b).getByText(/Its stored hash doesn’t match the hash recomputed from the entry \(.*Platform · feature flag changed\)/)).toBeInTheDocument();
    const row = (await screen.findAllByRole('row')).find((r) => r.getAttribute('data-chain') === 'broken')!;
    expect(row).toHaveClass('bg-danger-bg/60');
    await userEvent.click(within(b).getByRole('button', { name: 'Show entry' }));
    const details = await screen.findByRole('region', { name: 'Chain break' });
    expect(within(details).getByText('Hash mismatch')).toBeInTheDocument();
    expect(within(details).getByText('b'.repeat(64))).toBeInTheDocument();
    expect(scroll).toHaveBeenCalled();
  });

  it('broken: Show entry switches to filter[chain_status]=broken when the row is not on this page', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const broken = auditEntry('E_BROKEN', { chain: { status: 'broken', chain_key: 'platform', seq: 1_284_102, hash: 'a'.repeat(64), prev_hash: 'c'.repeat(64) } });
    const api = mockApi([
      chainOk(chainSummary('broken')),
      on('GET', '/admin/audit-logs', (c) => cursorList(c.url.searchParams.get('filter[chain_status]') === 'broken' ? [broken] : [auditEntry('E1')])),
    ]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    const b = await banner();
    await screen.findAllByText('Staff · role changed');
    await userEvent.click(within(b).getByRole('button', { name: 'Show entry' }));
    await waitFor(() => expect(api.find('GET', '/admin/audit-logs').at(-1)!.url.searchParams.get('filter[chain_status]')).toBe('broken'));
    expect(await screen.findByRole('region', { name: 'Chain break' })).toBeInTheDocument();
  });
});

describe('Verify chain', () => {
  it('starts a full verification, then polls every 5 s until it finishes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let state: AuditChainSummary = chainSummary('intact');
    const api = mockApi([
      on('GET', '/admin/audit-logs/chain', () => jsonResponse(200, { data: state })),
      on('POST', '/admin/audit-logs/verifications', () => {
        state = chainSummary('verifying');
        return jsonResponse(202, { data: verification({ id: 'V2', status: 'queued', rows_checked: 0, progress_percent: 0, finished_at: null }) });
      }),
      listOk(),
    ]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    await banner();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole('button', { name: 'Verify chain' }));
    await waitFor(() => expect(api.find('POST', '/admin/audit-logs/verifications')).toHaveLength(1));
    expect(api.find('POST', '/admin/audit-logs/verifications')[0]!.body).toEqual({ scope: 'full', tenant_id: null });
    expect(await screen.findByRole('button', { name: 'Verifying…' })).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('chain-pill')).toHaveTextContent('Verifying 63%'));
    const before = api.find('GET', '/admin/audit-logs/chain').length;
    state = chainSummary('intact');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await waitFor(() => expect(api.find('GET', '/admin/audit-logs/chain').length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getByTestId('chain-pill')).toHaveTextContent('Chain intact'));
    const after = api.find('GET', '/admin/audit-logs/chain').length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(api.find('GET', '/admin/audit-logs/chain').length).toBe(after);
    expect(screen.getByRole('button', { name: 'Verify chain' })).toBeEnabled();
  });

  it('409 verification_running refreshes and says a check is running', async () => {
    mockApi([
      chainOk(chainSummary('intact')),
      on('POST', '/admin/audit-logs/verifications', () => jsonResponse(409, { error: { code: 'verification_running', message: 'Running.' } })),
      listOk(),
    ]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    await banner();
    await userEvent.click(screen.getByRole('button', { name: 'Verify chain' }));
    expect(await screen.findByText('A chain check is already running. Showing its progress.')).toBeInTheDocument();
  });

  it('is hidden without manage_incidents; Export CSV hidden without manage_settings', async () => {
    mockApi([chainOk(chainSummary('intact')), listOk()], { session: adminSession('billing') });
    const { unmount } = renderApp(<AppRoutes />, { route: '/audit-log' });
    await banner();
    expect(screen.queryByRole('button', { name: 'Verify chain' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
    unmount();
    mockApi([chainOk(chainSummary('intact')), listOk()], { session: adminSession('support') });
    renderApp(<AppRoutes />, { route: '/audit-log' });
    await banner();
    expect(screen.getByRole('button', { name: 'Verify chain' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
  });
});

describe('Export CSV and filters', () => {
  it('exports with the list filters (no cursor); 422 export_too_large shows the limit', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    let tooLarge = false;
    const api = mockApi([
      chainOk(chainSummary('intact')),
      on('GET', '/admin/audit-logs/export', () =>
        tooLarge
          ? jsonResponse(422, { error: { code: 'export_too_large', message: 'Too large.', details: { limit: 50000 } } })
          : new Response('id,action\n', { status: 200, headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="audit-log.csv"' } }),
      ),
      listOk(),
    ]);
    renderApp(<AppRoutes />, { route: '/audit-log?actor_type=platform_user&chain_status=sealed' });
    await banner();
    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(api.find('GET', '/admin/audit-logs/export')).toHaveLength(1));
    const p = api.find('GET', '/admin/audit-logs/export')[0]!.url.searchParams;
    expect(p.get('filter[actor_type]')).toBe('platform_user');
    expect(p.get('filter[chain_status]')).toBe('sealed');
    expect(p.get('cursor')).toBeNull();
    expect(p.get('per_page')).toBeNull();
    tooLarge = true;
    await userEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(await screen.findByText('Too many rows to export. Narrow the dates or filters (max 50,000 rows).')).toBeInTheDocument();
  });

  it('the Chain filter maps to filter[chain_status]', async () => {
    const api = mockApi([chainOk(chainSummary('intact')), listOk()]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    await banner();
    await userEvent.selectOptions(screen.getByLabelText('Chain'), 'legacy');
    await waitFor(() => expect(api.find('GET', '/admin/audit-logs').at(-1)!.url.searchParams.get('filter[chain_status]')).toBe('legacy'));
  });
});

describe('expanded row (AuditLogRow 43:3961)', () => {
  it('shows Event ID, Request ID, user agent, IP, entry hash ← prev and the Before / After diff; no session', async () => {
    mockApi([chainOk(chainSummary('intact')), listOk()]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    await banner();
    await userEvent.click((await screen.findAllByRole('button', { name: 'Show details' }))[0]!);
    expect(screen.getByText('E1')).toBeInTheDocument();
    expect(screen.getByText('req_7f2a91c4')).toBeInTheDocument();
    expect(screen.getByText('Chrome 131 · macOS 15')).toBeInTheDocument();
    expect(screen.getByText('9f3c…a71e ← prev 4b02…c9d1')).toBeInTheDocument();
    expect(screen.queryByText('Session')).toBeNull();
    const before = screen.getByRole('figure', { name: 'Before' });
    const after = screen.getByRole('figure', { name: 'After' });
    expect(within(before).getByText('"role": "support",')).toBeInTheDocument();
    expect(within(after).getByText('"role": "billing",')).toBeInTheDocument();
    expect(within(after).getByText('"totp_secret": "[redacted]"')).toBeInTheDocument();
    expect(within(before).getByText('"role": "support",').closest('[data-kind]')).toHaveClass('bg-danger-bg');
    expect(within(after).getByText('"totp_secret": "[redacted]"').closest('[data-kind]')).not.toHaveClass('bg-success-bg');
    expect(screen.getByText('2 changed')).toBeInTheDocument();
    expect(screen.queryByText('Details (meta)')).toBeNull();
  });

  it('pending rows say they are not sealed yet and fall back to meta without a diff', async () => {
    mockApi([chainOk(chainSummary('intact')), listOk()]);
    renderApp(<AppRoutes />, { route: '/audit-log' });
    await banner();
    await userEvent.click((await screen.findAllByRole('button', { name: 'Show details' }))[1]!);
    expect(screen.getByText('Not sealed yet · sealed within 2 minutes')).toBeInTheDocument();
    expect(screen.getByText('Details (meta)')).toBeInTheDocument();
  });

  it('the merchant audit tab shares the component (diff without the Target column)', async () => {
    renderApp(<AuditTable showTenant={false} rows={[auditEntry('E7')]} />);
    expect(screen.queryByRole('columnheader', { name: 'Target' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(screen.getByRole('figure', { name: 'After' })).toBeInTheDocument();
  });
});
