import { describe, expect, it, vi } from 'vitest';
import {
  ALERT_RULE_KEYS, AUDIT_CHAIN_BREAK_LABELS, AUDIT_CHAIN_BREAK_REASONS, AUDIT_EXPORT_MAX_ROWS, CSP_APPS, CSP_DIRECTIVES,
  CSP_LIMITS, CSP_VIOLATION_CLASS_LABELS, FINDING_LIMITS, FINDING_SLA_DAYS, FINDING_STATUSES, FINDING_STATUS_LABELS,
  SECURITY_ALERT_RULE_KEYS, auditVerificationReference, findingReference,
  type AdminAuditEntry,
} from '@storeplix/types';
import { adminAdvisoryQuery, adminAuditExportQuery, adminAuditQuery, adminCspViolationQuery, adminFindingQuery, createApiClient } from './index';

// PHASE-9D (§5, §9): CSP / security constants, admin.security.*, admin.auditChain.*, AdminAuditEntry chain + changes.

function json(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function setup(response: Response | (() => Response)) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => (typeof response === 'function' ? response() : response));
  const client = createApiClient({ baseUrl: 'http://api.test', fetch: fetchMock, getTenantId: () => 'T1', csrf: false });
  const call = (i = 0) => {
    const init = fetchMock.mock.calls[i]![1]!;
    return {
      url: new URL(String(fetchMock.mock.calls[i]![0])),
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: init.body === undefined || init.body === null ? undefined : JSON.parse(String(init.body)),
    };
  };
  return { client, call };
}

describe('PHASE-9D constants', () => {
  it('two audit-chain rules appended after the backup rules', () => {
    expect(SECURITY_ALERT_RULE_KEYS).toEqual(['audit_chain_broken', 'audit_seal_stale']);
    expect(ALERT_RULE_KEYS.slice(10)).toEqual(SECURITY_ALERT_RULE_KEYS);
  });

  it('CSP apps, directives, classes and limits', () => {
    expect(CSP_APPS).toEqual(['storefront', 'merchant', 'admin']);
    expect(CSP_DIRECTIVES).toContain('script-src-elem');
    expect(CSP_DIRECTIVES[CSP_DIRECTIVES.length - 1]).toBe('other');
    expect(Object.keys(CSP_VIOLATION_CLASS_LABELS)).toEqual(['extension', 'content', 'review', 'investigate']);
    expect(CSP_LIMITS).toMatchObject({ bodyMaxBytes: 16384, reportsPerBody: 20, retentionDays: 30 });
  });

  it('finding SLA, statuses and references', () => {
    expect(FINDING_SLA_DAYS).toEqual({ critical: 3, high: 7, medium: 30, low: 90, info: null });
    expect(FINDING_STATUSES).toEqual(['open', 'fixing', 'fixed', 'accepted_risk']);
    expect(FINDING_STATUS_LABELS.accepted_risk).toBe('Accepted risk');
    expect(FINDING_LIMITS).toMatchObject({ noteMin: 10, acceptedMaxDays: 90 });
    expect(findingReference(7)).toBe('PT-7');
    expect(auditVerificationReference(12)).toBe('VER-12');
  });

  it('break reasons all have labels; export cap', () => {
    expect(Object.keys(AUDIT_CHAIN_BREAK_LABELS)).toEqual([...AUDIT_CHAIN_BREAK_REASONS]);
    expect(AUDIT_EXPORT_MAX_ROWS).toBe(50000);
  });

  it('AdminAuditEntry carries request_id, chain and changes', () => {
    const e: AdminAuditEntry = {
      id: '01JAUDIT000000000000000000', action: 'staff.role_changed',
      actor: { type: 'user', id: null, name: null, email: null }, tenant: null, subject: null, reason: null,
      ip: null, user_agent: null, meta: null, impersonation_id: null, created_at: '2026-12-20T00:00:00Z',
      request_id: 'req-12345678',
      chain: { status: 'sealed', chain_key: 'platform', seq: 3, hash: 'a'.repeat(64), prev_hash: 'b'.repeat(64) },
      changes: [{ field: 'role', kind: 'values', before: 'staff', after: 'admin' }, { field: 'password', kind: 'redacted', before: null, after: null }],
    };
    expect(e.chain.seq).toBe(3);
    expect(e.changes).toHaveLength(2);
  });
});

describe('PHASE-9D admin client', () => {
  it('security reads are account-level GETs', async () => {
    const { client, call } = setup(() => json(200, { data: {}, meta: { next_cursor: null, prev_cursor: null, per_page: 25 } }));
    await client.admin.security.overview();
    await client.admin.security.advisories({ severity: 'high' });
    await client.admin.security.cspViolations({ range: '7d', app: 'storefront' });
    await client.admin.security.findings.list({ status: 'open' });
    await client.admin.security.findings.get('01JFIND0000000000000000000');
    expect(call(0).url.pathname).toBe('/api/v1/admin/security');
    expect(call(1).url.pathname).toBe('/api/v1/admin/security/advisories');
    expect(call(1).url.searchParams.get('filter[severity]')).toBe('high');
    expect(call(2).url.pathname).toBe('/api/v1/admin/security/csp-violations');
    expect(call(2).url.searchParams.get('filter[range]')).toBe('7d');
    expect(call(2).url.searchParams.get('filter[app]')).toBe('storefront');
    expect(call(3).url.searchParams.get('filter[status]')).toBe('open');
    expect(call(4).url.pathname).toBe('/api/v1/admin/security/findings/01JFIND0000000000000000000');
    for (let i = 0; i <= 4; i++) {
      expect(call(i).method).toBe('GET');
      expect(call(i).headers['X-Tenant-Id']).toBeUndefined();
    }
  });

  it('finding update is a PATCH with the version and note', async () => {
    const { client, call } = setup(() => json(200, { data: {} }));
    await client.admin.security.findings.update('01JFIND0000000000000000000', { version: 4, note: 'Fixed in PR 123, retested', status: 'fixed', retest: { status: 'passed', at: '2027-01-10', by: 'Vendor' } });
    expect(call(0).method).toBe('PATCH');
    expect(call(0).body).toMatchObject({ version: 4, status: 'fixed', retest: { status: 'passed' } });
  });

  it('audit chain: summary, verifications, start', async () => {
    const { client, call } = setup(() => json(200, { data: {}, meta: { next_cursor: null, prev_cursor: null, per_page: 25 } }));
    await client.admin.auditChain.summary();
    await client.admin.auditChain.verifications('c1');
    await client.admin.auditChain.verification('01JVER00000000000000000000');
    await client.admin.auditChain.startVerification({ scope: 'full' });
    expect(call(0).url.pathname).toBe('/api/v1/admin/audit-logs/chain');
    expect(call(1).url.pathname).toBe('/api/v1/admin/audit-logs/verifications');
    expect(call(1).url.searchParams.get('cursor')).toBe('c1');
    expect(call(2).url.pathname).toBe('/api/v1/admin/audit-logs/verifications/01JVER00000000000000000000');
    expect(call(3).method).toBe('POST');
    expect(call(3).body).toEqual({ scope: 'full', tenant_id: null });
  });

  it('queries send only set filters; export drops paging; chain_status filter', () => {
    expect(adminCspViolationQuery()).toEqual({ 'filter[range]': undefined, 'filter[app]': undefined, 'filter[class]': undefined });
    expect(adminAdvisoryQuery({ status: 'ignored', per_page: 50 })).toMatchObject({ 'filter[status]': 'ignored', per_page: 50 });
    expect(adminFindingQuery({ severity: 'high' })['filter[severity]']).toBe('high');
    expect(adminAuditQuery({ chain_status: 'broken' })['filter[chain_status]']).toBe('broken');
    const q = adminAuditExportQuery({ action: 'billing.', cursor: 'x', per_page: 10 });
    expect(q['filter[action]']).toBe('billing.');
    expect('cursor' in q).toBe(false);
    expect('per_page' in q).toBe(false);
  });
});
