import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { urls } from '../support/api';
import { REPORT_TOKEN, cleanupReports, report, resetReportLimiter, storedRows, type ReportPath } from '../support/backups';

/**
 * PHASE-9B §4, P9B-7, P9B-8, P9B-15, S364, S366, S367: the backup host's report endpoints over HTTP.
 * Needs `BACKUP_REPORT_TOKEN` (same value as the API) in this run. Every row uses a `qa9b` run_id / reporter and is
 * deleted afterwards. "Empty BACKUP_REPORT_TOKEN → 404" needs a server started without the token: Pest covers it.
 */
test.describe.configure({ mode: 'serial' });

const iso = (offsetSeconds = 0) => new Date(Date.now() + offsetSeconds * 1000).toISOString();
const id = (label: string) => `qa9b-${label}-${randomUUID().slice(0, 8)}`;
const DAY = 86_400;

const run = (extra: Record<string, unknown> = {}) => ({
  run_id: id('run'), kind: 'full', status: 'succeeded', started_at: iso(-600), finished_at: iso(-60), label: '20261129-020000F', size_bytes: 1_503_238_553,
  reporter: 'qa9b-db-1', tool_version: '2.54.0', ...extra,
});
/** The ten checks a passed drill must report (A5; `media_references_resolve` is optional, `within_rto` is the API's). */
const MANDATORY = ['migrations_current', 'rls_enabled', 'roles_present', 'row_counts_sane', 'latest_row_before_target', 'tenant_reads_isolated',
  'foreign_keys_valid', 'sequences_ahead', 'extensions_present', 'api_boots'] as const;
type Check = { key: string; passed: boolean; detail?: string };
/** All mandatory checks passing, with `over` replacing (or adding) entries by key. */
const checks = (...over: Check[]): Check[] => [
  ...MANDATORY.map((key) => over.find((c) => c.key === key) ?? { key, passed: true, ...(key === 'row_counts_sane' ? { detail: 'orders within 1%' } : {}) }),
  ...over.filter((c) => !(MANDATORY as readonly string[]).includes(c.key)),
];
const LABELS = ['Migrations current', 'RLS enabled on all RLS tables', 'DB roles present', 'Row counts sane', 'Latest order ≤ target time',
  'Tenant reads go through RLS', 'FKs valid', 'Sequences ahead of max ids', 'Extensions present', 'API boots', 'Finished under 1 h'];
const drill = (extra: Record<string, unknown> = {}) => ({
  run_id: id('drill'), started_at: iso(-3000), finished_at: iso(-600), target_time: iso(-4800), result: 'passed', run_by: 'QA 9b', host: 'qa9b-drill',
  restored_from_label: '20261129-020000F', durations: { restore_seconds: 1400, wal_replay_seconds: 300, verify_seconds: 90, total_seconds: 2400 },
  checks: checks(), ...extra,
});
const snapshot = (reportedAt: string, extra: Record<string, unknown> = {}) => ({
  reported_at: reportedAt, reporter: 'qa9b-db-1', earliest_recovery_at: iso(-14 * DAY), latest_recovery_at: iso(-60),
  repository: { size_bytes: 9_000_000, full_count: 3, differential_count: 12, wal_size_bytes: 1_000_000, encrypted: true },
  archiver: { last_archived_at: iso(-30), last_archived_wal: '00000001000000A3000000C1', failed_count: 0, archive_mode: 'on' }, ...extra,
});

test.beforeAll(() => {
  expect(REPORT_TOKEN.length, 'BACKUP_REPORT_TOKEN (≥ 32 chars, same as the API) must be set for this run').toBeGreaterThanOrEqual(32);
  cleanupReports();
});
test.beforeEach(() => resetReportLimiter());
test.afterAll(() => cleanupReports());

test('S364: no token and a wrong token are 401 on all three endpoints, before validation, and store nothing', async () => {
  const bodies: Array<[ReportPath, Record<string, unknown>]> = [
    ['runs', run({ run_id: 'qa9b-unauthorised' })],
    ['drills', drill({ run_id: 'qa9b-unauthorised' })],
    ['status', snapshot(iso(), { reporter: 'qa9b-unauthorised' })],
  ];
  for (const [path, body] of bodies) {
    for (const token of [null, '', 'wrong-token-0123456789abcdef0123456789abcdef', REPORT_TOKEN.slice(0, -1), `${REPORT_TOKEN}x`]) {
      for (const payload of [body, {}]) {
        const r = await report(path, payload, token);
        expect([r.status, r.json.error?.code], `${path} token=${token === null ? 'none' : `${token.length} chars`}`).toEqual([401, 'unauthenticated']);
      }
      resetReportLimiter();
    }
  }
  expect(storedRows('backup_runs', 'qa9b-unauthorised')).toEqual([]);
  expect(storedRows('restore_drills', 'qa9b-unauthorised')).toEqual([]);
  expect(storedRows('backup_status_reports', 'qa9b-unauthorised')).toEqual([]);
});

test('the endpoints only take POST', async ({ request }) => {
  for (const path of ['runs', 'drills', 'status']) {
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const r = await request.fetch(`${urls.api}/api/v1/internal/backups/${path}`, {
        method, headers: { Accept: 'application/json', Authorization: `Bearer ${REPORT_TOKEN}` }, failOnStatusCode: false,
      });
      expect([404, 405], `${method} ${path} → ${r.status()}`).toContain(r.status());
    }
  }
});

test('S367: runs are 201 first, then a 200 replay with the stored row unchanged', async () => {
  const body = run();
  const first = await report('runs', body);
  expect(first.status, first.text).toBe(201);
  expect(first.json.data).toMatchObject({ kind: 'full', status: 'succeeded', label: '20261129-020000F', size_bytes: 1_503_238_553, error: null });
  expect(first.json.data.duration_seconds).toBeGreaterThanOrEqual(539);
  expect(first.json.data.duration_seconds).toBeLessThanOrEqual(541);
  const replay = await report('runs', { ...body, kind: 'expire', status: 'failed', size_bytes: -5, error: 'changed', label: null });
  expect(replay.status, replay.text).toBe(200);
  expect(replay.json).toEqual(first.json);
  expect(storedRows('backup_runs', body.run_id)).toHaveLength(1);

  // The API writes the description of label-less runs; only expire may report freed (negative) bytes.
  const expire = await report('runs', run({ kind: 'expire', label: undefined, size_bytes: -1_288_490_188 }));
  expect([expire.status, expire.json.data.description, expire.json.data.size_bytes]).toEqual([201, 'Expired backups older than 14 days', -1_288_490_188]);
  const check = await report('runs', run({ kind: 'archive_check', label: undefined, size_bytes: undefined }));
  expect([check.status, check.json.data.description]).toEqual([201, 'WAL archive round trip']);
});

test('S367: drills are 201 first, then a 200 replay; the API numbers them, labels the checks and adds within_rto', async () => {
  const body = drill();
  const first = await report('drills', body);
  expect(first.status, first.text).toBe(201);
  const d = first.json.data;
  expect(d.reference).toBe(`DRILL-${String(d.number).padStart(4, '0')}`);
  expect([d.result, d.checks_passed, d.checks_total, d.target_seconds]).toEqual(['passed', 11, 11, 3600]);
  expect(d.checks.map((c: { key: string; label: string; passed: boolean }) => [c.key, c.label, c.passed])).toEqual(
    [...MANDATORY, 'within_rto'].map((k, i) => [k, LABELS[i], true]),
  );
  expect(d.checks.find((c: { key: string }) => c.key === 'row_counts_sane').detail).toBe('orders within 1%');
  expect(d.report_source).toBe('infrastructure/backup/restore-drill.sh');
  const replay = await report('drills', { ...body, result: 'failed', notes: 'changed', checks: [] });
  expect(replay.status, replay.text).toBe(200);
  expect(replay.json).toEqual(first.json);
  expect(storedRows('restore_drills', body.run_id)).toHaveLength(1);
});

test('P9B-15: a reported pass becomes failed when any check failed, or when the total is over the RTO', async () => {
  const badCheck = await report('drills', drill({
    checks: checks({ key: 'row_counts_sane', passed: false, detail: 'orders 12% below source at target time' }),
  }));
  expect(badCheck.status, badCheck.text).toBe(201);
  expect([badCheck.json.data.result, badCheck.json.data.checks_passed, badCheck.json.data.checks_total]).toEqual(['failed', 10, 11]);

  // The reporter claims within_rto: the API overrides it from total_seconds.
  const slow = await report('drills', drill({
    started_at: iso(-5000), target_time: iso(-6000), durations: { total_seconds: 3601 }, checks: checks({ key: 'within_rto', passed: true, detail: 'claimed' }),
  }));
  expect(slow.status, slow.text).toBe(201);
  expect([slow.json.data.result, slow.json.data.checks_passed, slow.json.data.checks_total]).toEqual(['failed', 10, 11]);
  const rto = slow.json.data.checks.find((c: { key: string }) => c.key === 'within_rto');
  expect(rto).toMatchObject({ key: 'within_rto', passed: false });
  expect(rto.detail).not.toBe('claimed');

  const exact = await report('drills', drill({ started_at: iso(-5000), target_time: iso(-6000), durations: { total_seconds: 3600 } }));
  expect([exact.status, exact.json.data.result]).toEqual([201, 'passed']);
  // A failure reported by the script stays failed even when every check passed.
  const scriptFailed = await report('drills', drill({ result: 'failed' }));
  expect([scriptFailed.status, scriptFailed.json.data.result]).toEqual([201, 'failed']);
});

test('A5: a reported pass that skipped a mandatory check is stored as failed; the optional media check may be left out', async () => {
  for (const key of MANDATORY) {
    const r = await report('drills', drill({ checks: checks().filter((c) => c.key !== key) }));
    expect([r.status, r.json.data?.result, r.json.data?.checks_passed, r.json.data?.checks_total], `without ${key}: ${r.text.slice(0, 200)}`).toEqual([201, 'failed', 10, 10]);
  }
  const withMedia = await report('drills', drill({ checks: checks({ key: 'media_references_resolve', passed: true }) }));
  expect([withMedia.status, withMedia.json.data.result, withMedia.json.data.checks_total]).toEqual([201, 'passed', 12]);
});

const invalid: Array<[ReportPath, string, () => unknown, string]> = [
  ['runs', 'short run_id', () => run({ run_id: 'qa9b' }), 'run_id'],
  ['runs', 'run_id with a space', () => run({ run_id: 'qa9b bad id' }), 'run_id'],
  ['runs', 'unknown kind', () => run({ kind: 'incremental' }), 'kind'],
  ['runs', 'unknown status', () => run({ status: 'running' }), 'status'],
  ['runs', 'label with a slash', () => run({ label: '../../etc' }), 'label'],
  ['runs', 'negative size outside expire', () => run({ size_bytes: -1 }), 'size_bytes'],
  ['runs', 'error over 2,000 chars', () => run({ error: 'x'.repeat(2001) }), 'error'],
  ['runs', 'finish over 5 min in the future', () => run({ finished_at: iso(600) }), 'finished_at'],
  ['runs', 'finish over 30 days ago', () => run({ started_at: iso(-31 * DAY - 60), finished_at: iso(-31 * DAY) }), 'finished_at'],
  ['runs', 'start over 7 days before the finish', () => run({ started_at: iso(-7 * DAY - 120), finished_at: iso(-60) }), 'started_at'],
  ['runs', 'size as a numeric string', () => run({ size_bytes: '1503238553' }), 'size_bytes'],
  ['drills', 'total as a numeric string', () => drill({ durations: { total_seconds: '2400' } }), 'durations.total_seconds'],
  ['status', 'repository size as a numeric string', () => snapshot(iso(), { repository: { size_bytes: '9000000', full_count: 3, differential_count: 12, wal_size_bytes: 1, encrypted: true } }), 'repository.size_bytes'],
  ['runs', 'start after finish', () => run({ started_at: iso(-10), finished_at: iso(-60) }), 'started_at'],
  ['drills', 'target after start', () => drill({ target_time: iso(-1000) }), 'target_time'],
  ['drills', 'total below the stages', () => drill({ durations: { restore_seconds: 100, verify_seconds: 50, total_seconds: 149 } }), 'durations.total_seconds'],
  ['drills', 'stage over a day', () => drill({ durations: { restore_seconds: 86_401, total_seconds: 86_400 } }), 'durations.restore_seconds'],
  ['drills', 'unknown check key', () => drill({ checks: [{ key: 'made_up', passed: true }] }), 'checks.0.key'],
  ['drills', 'duplicate check key', () => drill({ checks: [{ key: 'api_boots', passed: true }, { key: 'api_boots', passed: false }] }), 'checks.0.key'],
  ['drills', 'check detail over 200 chars', () => drill({ checks: [{ key: 'api_boots', passed: true, detail: 'x'.repeat(201) }] }), 'checks.0.detail'],
  ['drills', 'notes over 2,000 chars', () => drill({ notes: 'x'.repeat(2001) }), 'notes'],
  ['status', 'missing repository', () => snapshot(iso(), { repository: undefined }), 'repository'],
  ['status', 'negative repository size', () => snapshot(iso(), { repository: { size_bytes: -1, full_count: 1, differential_count: 1, wal_size_bytes: 1, encrypted: true } }), 'repository.size_bytes'],
  ['status', 'bad WAL segment', () => snapshot(iso(), { archiver: { last_failed_wal: 'not-a-segment' } }), 'archiver.last_failed_wal'],
  ['status', 'bad archive_mode', () => snapshot(iso(), { archiver: { archive_mode: 'maybe' } }), 'archiver.archive_mode'],
  ['status', 'reported_at in the future', () => snapshot(iso(600)), 'reported_at'],
];

test('422 validation_failed names the field and stores nothing', async () => {
  for (const [path, label, body, field] of invalid) {
    const payload = body() as Record<string, unknown>;
    const r = await report(path, payload);
    expect([r.status, r.json.error?.code], `${path}: ${label}: ${r.text.slice(0, 300)}`).toEqual([422, 'validation_failed']);
    expect(Object.keys(r.json.error.details?.fields ?? r.json.error.details ?? {}), `${path}: ${label}: ${r.text.slice(0, 300)}`).toContain(field);
    if (path !== 'status' && String(payload.run_id).match(/^qa9b-[\w-]+$/)) {
      expect(storedRows(path === 'runs' ? 'backup_runs' : 'restore_drills', String(payload.run_id)), `${path}: ${label}`).toEqual([]);
    }
  }
  expect(storedRows('backup_status_reports', 'qa9b-db-1')).toEqual([]);
});

test('S366: error, notes and check detail are redacted and cut before they are stored', async () => {
  const secrets = ['AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'qaBearerValue0123456789', 'qaUrlPassw0rd', 'qaCipherPass9'];
  const text = `${secrets[0]} secret=${secrets[1]} Authorization: Bearer ${secrets[2]} postgres://storeplix:${secrets[3]}@db-1:5432/x repo1-cipher-pass=${secrets[4]}`;
  const body = run({ status: 'failed', error: `${text} ${'y'.repeat(400)}` });
  const r = await report('runs', body);
  expect(r.status, r.text).toBe(201);
  expect(r.json.data.error.length).toBeLessThanOrEqual(200);
  expect(r.json.data.error).toContain('[redacted]');

  const html = '<img src=x onerror=alert(1)>';
  const d = drill({ notes: `${html} ${text}`, checks: checks({ key: 'api_boots', passed: true, detail: `password=${secrets[4]}` }) });
  const dr = await report('drills', d);
  expect(dr.status, dr.text).toBe(201);
  expect(dr.json.data.notes).toContain(html); // plain text: kept as typed, the page never renders it as HTML
  expect(dr.json.data.notes).toContain('[redacted]');
  expect(dr.json.data.checks.find((c: { key: string }) => c.key === 'api_boots').detail).toBe('password=[redacted]');

  const stored = JSON.stringify([storedRows('backup_runs', body.run_id), storedRows('restore_drills', d.run_id)]);
  for (const s of secrets) for (const where of [r.text, dr.text, stored, stored.replaceAll('\\', '')]) expect(where).not.toContain(s);
});

test('P9B-8: an older or equal status snapshot is ignored with 202; a newer one is stored', async () => {
  const newest = iso(60); // newer than any backups:fake snapshot; inside the 5-minute clock allowance
  const ok = await report('status', snapshot(newest, { reporter: 'qa9b-newest' }));
  expect([ok.status, ok.text]).toEqual([202, '']);
  expect(storedRows('backup_status_reports', 'qa9b-newest')).toHaveLength(1);
  for (const [reporter, at] of [['qa9b-older', iso(-900)], ['qa9b-equal', newest]] as const) {
    const ignored = await report('status', snapshot(at, { reporter, repository: { size_bytes: 1, full_count: 0, differential_count: 0, wal_size_bytes: 0, encrypted: false } }));
    expect([ignored.status, ignored.text], reporter).toEqual([202, '']);
    expect(storedRows('backup_status_reports', reporter), reporter).toEqual([]);
  }
  expect(storedRows('backup_status_reports', 'qa9b-newest')[0]).toMatchObject({ full_count: 3, differential_count: 12 });
});

test('P9B-QA-E1 (fixed): a password URL without a user name is redacted (S366)', async () => {
  const r = await report('runs', run({ status: 'failed', error: 'connect failed: redis://:qaRedisPassw0rd@cache-1:6379/0' }));
  expect(r.status, r.text).toBe(201);
  expect(r.json.data.error).not.toContain('qaRedisPassw0rd');
});

test('P9B-QA-E1 (fixed): a password with a "/" inside a URL is redacted (S366)', async () => {
  const r = await report('runs', run({ status: 'failed', error: 'connect failed: postgres://storeplix:qaSlash/Passw0rd@db-1:5432/storeplix' }));
  expect(r.status, r.text).toBe(201);
  expect(r.json.data.error).not.toContain('qaSlash/Passw0rd');
});

test('P9B-QA-E2 (fixed): a bearer value after a "…token:" label is redacted (S366)', async () => {
  const r = await report('runs', run({ status: 'failed', error: 'curl: (22) sent BACKUP_REPORT_TOKEN: Bearer qaBearerAfterLabel0123456789' }));
  expect(r.status, r.text).toBe(201);
  expect(r.json.data.error).not.toContain('qaBearerAfterLabel0123456789');
});
