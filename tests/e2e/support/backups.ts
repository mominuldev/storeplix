import { resolve } from 'node:path';
import { request, type Page } from '@playwright/test';
import { E2E_ROOT, tinker, urls } from './api';
import { artisan, forgetOverviewCache } from './observability';

/**
 * PHASE-9B §14.1 QA helpers. Screens and rules run on `php artisan backups:fake` (P9B-23; it replaces every row of the
 * three backup tables, so never point these specs at a stack whose backup history matters). Start the API and the run
 * with the same `BACKUPS_MONITORED=true` and `BACKUP_REPORT_TOKEN` (TESTING.md "Phase 9b").
 */
export type BackupScenario = 'healthy' | 'degraded' | 'down' | 'never';

export const REPORT_TOKEN = process.env.BACKUP_REPORT_TOKEN ?? '';
export const BACKUP_RULES = ['backup_stale', 'wal_archive_stale', 'restore_drill_overdue'] as const;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Seeds the scenario; the command also refreshes the `backups` component and runs the alert evaluator once. */
export function backupsFake(scenario: BackupScenario): void {
  artisan('backups:fake', `--scenario=${scenario}`);
}

/** Removes the fake rows and the WAL flag file, then the alert incidents the three backup rules opened. */
export function clearBackups(): void {
  artisan('backups:fake', '--clear');
  cleanupBackupIncidents();
}

/** Drops the 15 s overview caches (backups page + health page) after a direct change to the rows. */
export function forgetBackupsCache(): void {
  tinker("App\\Domain\\Backups\\BackupOverview::forget(); echo 'ok';");
  forgetOverviewCache();
}

/** Deletes the system incidents opened by the three backup rules (their updates too). Test cleanup only. */
export function cleanupBackupIncidents(): void {
  tinker(
    [
      `$c = App\\Domain\\Observability\\ObservabilityDb::connection();`,
      `$ids = $c->table('incidents')->where('source','alert')->where('alert_component','backups')->whereIn('alert_rule',['${BACKUP_RULES.join("','")}'])->pluck('id')->all();`,
      `$c->table('incident_updates')->whereIn('incident_id',$ids)->delete();`,
      `$c->table('incidents')->whereIn('id',$ids)->delete(); App\\Domain\\Backups\\BackupOverview::forget(); echo count($ids);`,
    ].join(' '),
  );
  forgetOverviewCache();
}

/** Makes the backup host silent for `hours`: no newer snapshot, and every run / drill received before that. */
export function silenceBackupHost(hours: number): void {
  if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw new Error('hours');
  tinker(
    [
      `$c = App\\Domain\\Backups\\BackupsDb::connection(); $t = Carbon\\CarbonImmutable::now()->subHours(${hours});`,
      `$c->table('backup_status_reports')->where('reported_at','>',$t)->delete();`,
      `foreach (['backup_runs','restore_drills'] as $x) { $c->table($x)->where('created_at','>',$t)->update(['created_at'=>$t]); }`,
      `echo 'ok';`,
    ].join(' '),
  );
  forgetBackupsCache();
}

/**
 * Breaks exactly one thing on top of `backups:fake --scenario=healthy` (AC 3): the newest successful base backup is
 * 27+ h old, WAL archiving fails, or the last passed drill is 36+ days old. The caller runs the checks afterwards.
 */
export function breakOne(what: 'base_backup' | 'wal' | 'drill'): void {
  const code = {
    base_backup: `$c->table('backup_runs')->whereIn('kind',['full','differential'])->where('finished_at','>',$now->subHours(27))->delete();`,
    wal: `App\\Domain\\Backups\\BackupFakeFlag::write('down', ['archive_mode'=>'on','last_archived_offset_seconds'=>120,'failed_count'=>9,'last_failed_offset_seconds'=>30,'last_failed_wal'=>'00000001000000A2000000F3']);`,
    drill: `$c->table('restore_drills')->where('result','passed')->where('started_at','>',$now->subDays(37))->delete();`,
  }[what];
  tinker(`$c = App\\Domain\\Backups\\BackupsDb::connection(); $now = Carbon\\CarbonImmutable::now(); ${code} echo 'ok';`);
  forgetBackupsCache();
}

/** Removes every drill (the "No restore drills yet" state while runs are still reported). */
export function removeDrills(): void {
  tinker("App\\Domain\\Backups\\BackupsDb::connection()->table('restore_drills')->delete(); echo 'ok';");
  forgetBackupsCache();
}

/** One more `alerts:evaluate`, as the scheduler would run it a minute later. */
export function evaluateAlerts(): void {
  artisan('alerts:evaluate');
  forgetBackupsCache();
}

// ---------------------------------------------------------------------------------------------
// Machine endpoints (PHASE-9B §4): plain bearer, no session, straight to the API origin.
// ---------------------------------------------------------------------------------------------
export type ReportPath = 'runs' | 'drills' | 'status';

export async function report(path: ReportPath, body: unknown, token: string | null = REPORT_TOKEN): Promise<{ status: number; json: Json; text: string }> {
  const ctx = await request.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const res = await ctx.post(`${urls.api}/api/v1/internal/backups/${path}`, {
      data: body,
      headers: { Accept: 'application/json', ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
      failOnStatusCode: false,
    });
    const text = await res.text();
    return { status: res.status(), json: text ? (JSON.parse(text) as Json) : {}, text };
  } finally {
    await ctx.dispose();
  }
}

/** The `backup-report` limiter is 60/min per IP and these specs post more than that when run twice. */
export function resetReportLimiter(): void {
  tinker("foreach (['127.0.0.1','::1'] as $ip) { Illuminate\\Support\\Facades\\RateLimiter::clear(md5('backup-report'.'backup-report:'.$ip)); } echo 'ok';");
}

/**
 * `admin-health` is 60/min per staff user. A serial spec file makes more reads than a person would, so it starts each
 * test with a fresh window (a 429 here would say nothing about backups).
 */
export function resetAdminHealthLimiter(userId: string): void {
  if (!/^[0-9a-z]{26}$/i.test(userId)) throw new Error('bad user id');
  tinker(`Illuminate\\Support\\Facades\\RateLimiter::clear(md5('admin-health'.'admin-health:'.'${userId}')); echo 'ok';`);
}

/** Rows this spec created: runs / drills by run_id prefix `qa9b`, snapshots by reporter prefix `qa9b`. */
export function cleanupReports(): void {
  tinker(
    [
      `$c = App\\Domain\\Backups\\BackupsDb::connection();`,
      `foreach (['backup_runs','restore_drills'] as $x) { $c->table($x)->where('run_id','like','qa9b%')->delete(); }`,
      `$c->table('backup_status_reports')->where('reporter','like','qa9b%')->delete(); echo 'ok';`,
    ].join(' '),
  );
  forgetBackupsCache();
}

/** The stored rows for one `run_id` (runs or drills) or one `reporter` (snapshots). */
export function storedRows(table: 'backup_runs' | 'restore_drills' | 'backup_status_reports', key: string): Json[] {
  if (!/^qa9b[A-Za-z0-9._:-]*$/.test(key)) throw new Error('bad key');
  const col = table === 'backup_status_reports' ? 'reporter' : 'run_id';
  const out = tinker(`echo '<<'.App\\Domain\\Backups\\BackupsDb::connection()->table('${table}')->where('${col}','${key}')->get()->toJson().'>>';`);
  return JSON.parse(/<<(.*)>>/s.exec(out)?.[1] ?? 'null') as Json[];
}

/** Full-page screenshot under test-results/phase9b/{width}/{name}.png (`viewport`: for a drawer over the page). */
export async function shot(page: Page, name: string, area: 'full' | 'viewport' = 'full'): Promise<void> {
  const path = resolve(E2E_ROOT, `test-results/phase9b/${page.viewportSize()?.width ?? 0}/${name}.png`);
  // The sidebar and top bar are sticky: from a scrolled page they would cover content in the middle of the image.
  if (area === 'full') await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.screenshot({ path, fullPage: area === 'full' });
}
