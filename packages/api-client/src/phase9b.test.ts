import { describe, expect, it, vi } from 'vitest';
import {
  ALERT_RULE_KEYS, BACKUP_ALERT_RULE_KEYS, BACKUP_AUDIT_ACTIONS, BACKUP_RUN_ID_PATTERN, BACKUP_RUN_KINDS, BACKUP_RUN_KIND_LABELS,
  BACKUP_LIMITS, BACKUP_REPORT_LINE_PATTERN, BACKUP_REPORT_TIME_PATTERN,
  HEALTH_COMPONENTS, MANDATORY_RESTORE_DRILL_CHECK_KEYS, RESTORE_DRILL_CHECK_KEYS, RESTORE_DRILL_CHECK_LABELS, WAL_SEGMENT_PATTERN,
  formatBackupBytes, restoreDrillReference,
  type BackupStatusReportInput, type MonitoredComponentKey, type RestoreDrillReportInput,
} from '@storeplix/types';
import { adminBackupRunQuery, adminRestoreDrillQuery, createApiClient } from './index';

// PHASE-9B (§4–§12): backups component + rules, admin.backups.* (read-only), machine report shapes.

function json(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function setup(response: Response | (() => Response)) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => (typeof response === 'function' ? response() : response));
  const client = createApiClient({ baseUrl: 'http://api.test', fetch: fetchMock, getTenantId: () => 'T1', csrf: false });
  const call = (i = 0) => {
    const init = fetchMock.mock.calls[i]![1]!;
    return { url: new URL(String(fetchMock.mock.calls[i]![0])), method: init.method ?? 'GET', headers: init.headers as Record<string, string> };
  };
  return { client, call };
}

describe('PHASE-9B constants', () => {
  it('backups is the last Platform services component and a monitored key', () => {
    expect(HEALTH_COMPONENTS.find((c) => c.key === 'backups')).toEqual({ key: 'backups', group: 'platform', kind: 'internal', name: 'Backups' });
    const platform = HEALTH_COMPONENTS.filter((c) => c.group === 'platform').map((c) => c.key);
    expect(platform).toHaveLength(9);
    expect(platform[platform.length - 1]).toBe('backups');
    const k: MonitoredComponentKey = 'backups';
    expect(k).toBe('backups');
  });

  it('three backup rules appended after the 9a rules', () => {
    expect(BACKUP_ALERT_RULE_KEYS).toEqual(['backup_stale', 'wal_archive_stale', 'restore_drill_overdue']);
    expect(ALERT_RULE_KEYS.slice(7, 10)).toEqual(BACKUP_ALERT_RULE_KEYS);
  });

  it('run kinds and the twelve drill checks', () => {
    expect(BACKUP_RUN_KINDS).toEqual(['full', 'differential', 'expire', 'archive_check']);
    expect(Object.keys(BACKUP_RUN_KIND_LABELS)).toEqual([...BACKUP_RUN_KINDS]);
    expect(RESTORE_DRILL_CHECK_KEYS).toHaveLength(12);
    expect(Object.keys(RESTORE_DRILL_CHECK_LABELS)).toEqual([...RESTORE_DRILL_CHECK_KEYS]);
    expect(RESTORE_DRILL_CHECK_LABELS.within_rto).toBe('Finished under 1 h');
    expect(BACKUP_AUDIT_ACTIONS).toEqual(['backup.tenant_rows_restored']);
  });

  it('mandatory drill checks: all but media_references_resolve and within_rto, in display order (QA re-gate A5)', () => {
    expect(MANDATORY_RESTORE_DRILL_CHECK_KEYS).toHaveLength(10);
    expect(RESTORE_DRILL_CHECK_KEYS.filter((k) => !MANDATORY_RESTORE_DRILL_CHECK_KEYS.includes(k))).toEqual(['media_references_resolve', 'within_rto']);
    expect(MANDATORY_RESTORE_DRILL_CHECK_KEYS).toEqual(RESTORE_DRILL_CHECK_KEYS.filter((k) => MANDATORY_RESTORE_DRILL_CHECK_KEYS.includes(k)));
  });

  it('report time, single-line text and span limits (QA re-gate A4)', () => {
    expect(BACKUP_LIMITS.spanMaxSeconds).toBe(604800);
    for (const ok of ['2026-11-29T03:00:00Z', '1970-01-01T00:00:00Z', '9999-12-31T23:59:59.123456789+14:00', '2026-11-29t03:00:00z']) {
      expect(BACKUP_REPORT_TIME_PATTERN.test(ok)).toBe(true);
    }
    for (const bad of ['1969-12-31T23:59:59Z', '10000-01-01T00:00:00Z', '2026-11-29 03:00:00Z', '2026-11-29T03:00:00', 'yesterday', '2026-11-29T03:00:00+15:00']) {
      expect(BACKUP_REPORT_TIME_PATTERN.test(bad)).toBe(false);
    }
    expect(BACKUP_REPORT_LINE_PATTERN.test('pgBackRest 2.54.2')).toBe(true);
    expect(BACKUP_REPORT_LINE_PATTERN.test('a\u0000b')).toBe(false);
    expect(BACKUP_REPORT_LINE_PATTERN.test('a\nb')).toBe(false);
    expect(BACKUP_REPORT_LINE_PATTERN.test('a\u007fb')).toBe(false);
  });

  it('drill reference pads to 4 digits', () => {
    expect(restoreDrillReference(7)).toBe('DRILL-0007');
    expect(restoreDrillReference(12345)).toBe('DRILL-12345');
  });

  it('run id and WAL segment patterns', () => {
    expect(BACKUP_RUN_ID_PATTERN.test('db-1:20261129-200001F')).toBe(true);
    expect(BACKUP_RUN_ID_PATTERN.test('short')).toBe(false);
    expect(BACKUP_RUN_ID_PATTERN.test('db-1 20261129')).toBe(false);
    expect(BACKUP_RUN_ID_PATTERN.test('x'.repeat(81))).toBe(false);
    expect(WAL_SEGMENT_PATTERN.test('00000001000000A2000000F3')).toBe(true);
    expect(WAL_SEGMENT_PATTERN.test('00000001000000a2000000f3')).toBe(false);
  });

  it('byte format incl. freed bytes', () => {
    expect(formatBackupBytes(null)).toBe('—');
    expect(formatBackupBytes(512)).toBe('512 B');
    expect(formatBackupBytes(1536)).toBe('1.5 KB');
    expect(formatBackupBytes(1.4 * 1024 ** 3)).toBe('1.4 GB');
    expect(formatBackupBytes(-2 * 1024 ** 3)).toBe('−2.0 GB');
  });

  it('report shapes', () => {
    const drill: RestoreDrillReportInput = {
      run_id: 'drill-vm:2026-11-29T03:00:00Z',
      started_at: '2026-11-29T03:00:00Z',
      finished_at: '2026-11-29T03:41:00Z',
      target_time: '2026-11-29T02:30:00Z',
      result: 'passed',
      durations: { restore_seconds: 1500, wal_replay_seconds: 600, verify_seconds: 300, total_seconds: 2460 },
      checks: [{ key: 'rls_enabled', passed: true }],
    };
    const status: BackupStatusReportInput = {
      reported_at: '2026-11-29T03:45:00Z',
      repository: { size_bytes: 1, full_count: 2, differential_count: 12, wal_size_bytes: 3, encrypted: true },
      archiver: { failed_count: 0, archive_mode: 'on' },
    };
    expect(drill.checks[0]!.passed).toBe(true);
    expect(status.repository.encrypted).toBe(true);
  });
});

describe('PHASE-9B api-client', () => {
  it('overview and drill detail; account-level (no tenant header)', async () => {
    const { client, call } = setup(() => json(200, { data: {} }));
    await client.admin.backups.overview();
    expect(call(0).url.pathname).toBe('/api/v1/admin/backups');
    await client.admin.backups.drill('01JDRILL000000000000000000');
    expect(call(1).url.pathname).toBe('/api/v1/admin/backups/drills/01JDRILL000000000000000000');
    for (let i = 0; i <= 1; i++) {
      expect(call(i).method).toBe('GET');
      expect(call(i).headers['X-Tenant-Id']).toBeUndefined();
    }
  });

  it('queries send only set filters', () => {
    expect(adminBackupRunQuery()).toEqual({ 'filter[kind]': undefined, 'filter[status]': undefined, cursor: undefined, per_page: undefined });
    expect(adminBackupRunQuery({ kind: 'differential', status: 'failed', cursor: 'c1', per_page: 50 })).toEqual({
      'filter[kind]': 'differential', 'filter[status]': 'failed', cursor: 'c1', per_page: 50,
    });
    expect(adminBackupRunQuery({ cursor: '' }).cursor).toBeUndefined();
    expect(adminRestoreDrillQuery({ result: 'failed' })).toEqual({ 'filter[result]': 'failed', cursor: undefined, per_page: undefined });
  });

  it('runs and drills lists pass filters and fall back to an empty meta', async () => {
    const { client, call } = setup(() => json(200, { data: [] }));
    const runs = await client.admin.backups.runs({ kind: 'full' });
    expect(call(0).url.pathname).toBe('/api/v1/admin/backups/runs');
    expect(call(0).url.searchParams.get('filter[kind]')).toBe('full');
    expect(call(0).url.searchParams.has('filter[status]')).toBe(false);
    expect(runs.meta).toMatchObject({ per_page: 25, total: 0, next_cursor: null });
    const drills = await client.admin.backups.drills({ cursor: 'c2' });
    expect(call(1).url.pathname).toBe('/api/v1/admin/backups/drills');
    expect(call(1).url.searchParams.get('cursor')).toBe('c2');
    expect(drills.data).toEqual([]);
  });

  it('exposes no write method', () => {
    const { client } = setup(() => json(200, { data: {} }));
    expect(Object.keys(client.admin.backups).sort()).toEqual(['drill', 'drills', 'overview', 'runs']);
  });
});
