import type {
  AdminAuditEntry,
  AuditChainBreak,
  AuditChainSummary,
  AuditChainVerification,
  CspViolationGroup,
  DependencyAdvisory,
  SecurityFinding,
  SecurityFindingSummary,
  SecurityOverview,
} from '@storeplix/types';

// PHASE-9D test fixtures (Security page 2167:11866, drawer 2167:12189, audit chain 2169:13359 – 2169:13383). Times are
// fixed; tests freeze Date at 2026-12-05 12:00 Asia/Dhaka (06:00Z).
export const NOW = '2026-12-05T06:00:00Z';

export function verification(o: Partial<AuditChainVerification> = {}): AuditChainVerification {
  return {
    id: 'V1',
    number: 12,
    scope: 'full',
    tenant: null,
    status: 'passed',
    triggered_by: { type: 'schedule', id: null, name: null },
    rows_total: 1_284_553,
    rows_checked: 1_284_553,
    chains_checked: 3_482,
    legacy_rows_skipped: 0,
    progress_percent: null,
    breaks: [],
    error_code: null,
    queued_at: '2026-12-04T21:00:00Z',
    started_at: '2026-12-04T21:00:05Z',
    finished_at: '2026-12-04T21:20:00Z',
    ...o,
  };
}

export const chainBreak = (o: Partial<AuditChainBreak> = {}): AuditChainBreak => ({
  chain_key: 'platform',
  tenant: null,
  seq: 1_284_102,
  entry_id: 'E_BROKEN',
  action: 'platform.feature_flag_changed',
  occurred_at: '2026-11-18T17:05:44Z',
  reason: 'hash_mismatch',
  stored_hash: 'a'.repeat(64),
  recomputed_hash: 'b'.repeat(64),
  prev_hash: 'c'.repeat(64),
  ...o,
});

export function chainSummary(status: AuditChainSummary['status'] = 'intact', o: Partial<AuditChainSummary> = {}): AuditChainSummary {
  const base: AuditChainSummary = {
    status,
    last_verified_at: status === 'never_verified' ? null : '2026-12-04T21:00:00Z',
    entries_checked: status === 'never_verified' ? null : 1_284_553,
    entries_total: status === 'never_verified' ? null : 1_284_553,
    progress_percent: null,
    broken_at: null,
    failure_reason: null,
    current: null,
    last_finished: status === 'never_verified' ? null : verification(),
    next_scheduled_at: '2026-12-05T21:00:00Z',
    chains: 3_483,
    unsealed_rows: 4,
    oldest_unsealed_seconds: 20,
    legacy_rows_estimate: 900_000,
    cutover_at: '2026-12-01T00:00:00Z',
    last_anchor_at: '2026-12-05T00:15:00Z',
  };
  if (status === 'verifying') {
    Object.assign(base, {
      entries_checked: 812_400,
      entries_total: 1_284_553,
      progress_percent: 63,
      current: verification({ id: 'V2', number: 13, status: 'running', rows_checked: 812_400, progress_percent: 63, finished_at: null }),
    });
  }
  if (status === 'broken') {
    Object.assign(base, {
      broken_at: { entry_id: 'E_BROKEN', sequence: 1_284_102, occurred_at: '2026-11-18T17:05:44Z', action: 'platform.feature_flag_changed', chain_key: 'platform' },
      last_finished: verification({ status: 'failed', breaks: [chainBreak()] }),
    });
  }
  if (status === 'failed') {
    Object.assign(base, {
      failure_reason: 'timed_out',
      entries_checked: 640_112,
      last_finished: verification({ status: 'error', error_code: 'timed_out', rows_checked: 640_112 }),
    });
  }
  return { ...base, ...o };
}

export function overview(o: Partial<SecurityOverview> = {}): SecurityOverview {
  return {
    open_high: { total: 1, pentest: 1, dependency: 0 },
    dependency_audit: {
      configured: true,
      last_run_at: '2026-12-05T00:00:00Z',
      commit_sha: '0123456789abcdef',
      stale: false,
      result: 'passed',
      counts: { critical: 0, high: 0, moderate: 3, low: 7 },
      ecosystems: [
        { key: 'composer', packages: 142, counts: { critical: 0, high: 0, moderate: 1, low: 2 }, result: 'passed', duration_seconds: 41 },
        { key: 'pnpm', packages: 1284, counts: { critical: 0, high: 0, moderate: 2, low: 5 }, result: 'passed', duration_seconds: 58 },
      ],
      ignored_count: 1,
      next_ignore_expiry: '2026-12-31',
      policy: { fail_on_prod: ['critical', 'high'], fail_on_dev: ['critical'], exception_max_days: 30, exceptions_file: '.github/security/audit-exceptions.yml' },
    },
    csp: {
      modes: { storefront: 'report-only', merchant: 'enforce', admin: 'enforce' },
      sample_rate: { storefront: 0.1, merchant: 1, admin: 1 },
      reports_24h: 412,
      directives_24h: 4,
      apps_24h: 3,
      extension_share: 0.77,
    },
    pentest: { label: 'Pentest Nov 2026', fixed: 11, total: 14, open_by_severity: { critical: 0, high: 1, medium: 1, low: 1, info: 0 }, retest_on: '2026-12-15' },
    audit_chain: chainSummary('intact'),
    runbook_path: 'docs/deployment/SECURITY-INCIDENT.md',
    ...o,
  };
}

export const advisory = (o: Partial<DependencyAdvisory> = {}): DependencyAdvisory => ({
  id: 'A1',
  ecosystem: 'composer',
  package: 'guzzlehttp/psr7',
  apps: ['api'],
  dev_only: false,
  advisory_id: 'GHSA-wxmh-65f7-jcvw',
  title: 'CRLF header injection',
  severity: 'moderate',
  installed_version: '2.6.1',
  fixed_version: '2.6.3',
  first_seen_at: '2026-11-26T06:00:00Z',
  status: 'open',
  ignored_until: null,
  ignore_reason: null,
  linked_pr: 'PR #412 in review',
  ...o,
});

export const cspGroup = (o: Partial<CspViolationGroup> = {}): CspViolationGroup => ({
  directive: 'script-src-elem',
  app: 'storefront',
  disposition: 'report',
  reports: 318,
  pages: 41,
  last_seen_at: '2026-12-05T05:58:00Z',
  classification: 'extension',
  top_blocked_origins: [
    { origin: 'chrome-extension', count: 291 },
    { origin: 'https://cdn.jsdelivr.net', count: 27 },
  ],
  ...o,
});

export const findingSummary = (o: Partial<SecurityFindingSummary> = {}): SecurityFindingSummary => ({
  id: 'F1',
  ref: 'PT-3',
  title: 'Stored XSS in product preview',
  area: 'merchant dashboard · rich text',
  severity: 'high',
  owner: { id: 'U2', name: 'Tanvir Hasan' },
  due_on: '2026-12-15',
  overdue: false,
  status: 'fixing',
  retest: { status: 'pending', at: null, by: null },
  ...o,
});

export const finding = (o: Partial<SecurityFinding> = {}): SecurityFinding => ({
  ...findingSummary(),
  pentest_label: 'Pentest Nov 2026',
  cvss: 7.6,
  found_on: '2026-11-12',
  report_ref: 'report §4.3',
  description: 'Staff can save a product description containing an <img onerror> payload.',
  linked_fix: null,
  accepted_until: null,
  accepted_reason: null,
  version: 3,
  history: [
    { kind: 'imported', from: null, to: null, note: null, actor: { id: 'U1', name: 'Sadia Ahmed' }, at: '2026-11-12T04:04:00Z' },
    { kind: 'status', from: 'open', to: 'fixing', note: 'Sanitize the preview', actor: { id: 'U2', name: 'Tanvir Hasan' }, at: '2026-11-20T10:40:00Z' },
  ],
  ...o,
});

export const owners = [
  { user: { id: 'U1', name: 'Sadia Ahmed' }, platform_role: 'super_admin', is_you: true },
  { user: { id: 'U2', name: 'Tanvir Hasan' }, platform_role: 'support', is_you: false },
];

export function auditEntry(id: string, o: Partial<AdminAuditEntry> = {}): AdminAuditEntry {
  return {
    id,
    action: 'staff.role_changed',
    actor: { type: 'platform_user', id: 'U1', name: 'Sadia Ahmed', email: 'sadia@storeplix.com' },
    tenant: null,
    subject: { type: 'platform_user', id: 'U9' },
    reason: 'Promotion',
    ip: '103.112.54.21',
    user_agent: 'Chrome 131 · macOS 15',
    meta: { diff: { role: { before: 'support', after: 'billing' } } },
    impersonation_id: null,
    created_at: '2026-11-19T05:20:51Z',
    request_id: 'req_7f2a91c4',
    chain: { status: 'sealed', chain_key: 'platform', seq: 1_284_200, hash: '9f3c' + '0'.repeat(56) + 'a71e', prev_hash: '4b02' + '0'.repeat(56) + 'c9d1' },
    changes: [
      { field: 'role', kind: 'values', before: 'support', after: 'billing' },
      { field: 'totp_secret', kind: 'redacted', before: null, after: null },
    ],
    ...o,
  };
}
