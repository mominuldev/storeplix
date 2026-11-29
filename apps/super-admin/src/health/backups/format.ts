import type { BackupRunFilters, BackupRunStatus, RestoreDrillResult, WalArchiveState } from '@storeplix/types';
import type { BadgeTone } from '@storeplix/ui';
import { duration } from '../format';

// PHASE-9B §10 display helpers (Figma 2158:11503 / 2159:12259). All times in Asia/Dhaka.
const TZ = 'Asia/Dhaka';
const hm = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const hms = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const dm = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  day: 'numeric',
  month: 'short',
});
const dmy = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const wdm = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});
const dayKey = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const parse = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
};
const fmt = (iso: string | null | undefined, f: (d: Date) => string) => {
  const d = parse(iso);
  return d ? f(d) : '—';
};
// en-GB writes "Sun 29 Nov" as "Sun 29 Nov" on most engines but some add a comma after the weekday.
const noComma = (s: string) => s.replace(',', '');

/** "15 Nov 02:34" */
export const dayTime = (iso: string | null | undefined) => fmt(iso, (d) => `${dm.format(d)} ${hm.format(d)}`);
/** "Sun 29 Nov 02:00" */
export const weekdayTime = (iso: string | null | undefined) => fmt(iso, (d) => `${noComma(wdm.format(d))} ${hm.format(d)}`);
/** "18 Nov 2026 02:30" */
export const fullDayTime = (iso: string | null | undefined) => fmt(iso, (d) => `${dmy.format(d)} ${hm.format(d)}`);
/** "18 Nov 01:55:00" */
export const dayTimeSeconds = (iso: string | null | undefined) => fmt(iso, (d) => `${dm.format(d)} ${hms.format(d)}`);
/** "18 Nov 2026" */
export const fullDay = (iso: string | null | undefined) => fmt(iso, (d) => dmy.format(d));
/** "18 Nov 2026, 02:30" */
export const fullDateTime = (iso: string | null | undefined) => fmt(iso, (d) => `${dmy.format(d)}, ${hm.format(d)}`);
/** "18 Nov 2026, 01:55:00" */
export const fullDateTimeSeconds = (iso: string | null | undefined) => fmt(iso, (d) => `${dmy.format(d)}, ${hms.format(d)}`);

/** Runs table STARTED: "Today 10:30", "Yesterday 02:00", else "Sun 29 Nov 02:00". */
export function runStarted(iso: string | null | undefined, now = new Date()): string {
  const d = parse(iso);
  if (!d) return '—';
  const k = dayKey.format(d);
  if (k === dayKey.format(now)) return `Today ${hm.format(d)}`;
  if (k === dayKey.format(new Date(now.getTime() - 86_400_000))) return `Yesterday ${hm.format(d)}`;
  return weekdayTime(iso);
}

/** Seconds since `iso` (≥ 0); null when unknown. */
export function secondsSince(iso: string | null | undefined, now = Date.now()): number | null {
  const d = parse(iso);
  return d ? Math.max(0, Math.round((now - d.getTime()) / 1000)) : null;
}

/** Drill durations: "42 min", "1 h 08 min", "4 s"; days fall back to the 9a format. */
export function drillDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds < 0) return '—';
  if (seconds < 3600 || seconds >= 48 * 3600) return duration(seconds);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return m ? `${h} h ${String(m).padStart(2, '0')} min` : `${h} h`;
}

/** "14 d", "9.5 d", "—" (PITR window, one decimal from the API). */
export function windowDays(days: number | null | undefined): string {
  if (days === null || days === undefined) return '—';
  return `${Number(days.toFixed(1))} d`;
}

export const RUN_STATUS_LABELS: Record<BackupRunStatus, string> = {
  succeeded: 'Succeeded',
  failed: 'Failed',
};
export const runStatusTone: Record<BackupRunStatus, BadgeTone> = {
  succeeded: 'success',
  failed: 'danger',
};
export const DRILL_RESULT_LABELS: Record<RestoreDrillResult, string> = {
  passed: 'Passed',
  failed: 'Failed',
};
export const drillResultTone: Record<RestoreDrillResult, BadgeTone> = {
  passed: 'success',
  failed: 'danger',
};

/** WAL tile tone: failing/off red, stale amber. */
export const walTone: Record<WalArchiveState, 'default' | 'warning' | 'danger'> = {
  ok: 'default',
  unknown: 'default',
  stale: 'warning',
  failing: 'danger',
  off: 'danger',
};

/** "differential + WAL" / "full + WAL" from a pgBackRest label (`…F` full, `…D` differential). */
export function restoredFromKind(label: string | null): string | null {
  if (!label) return null;
  if (/D$/.test(label)) return 'differential + WAL';
  if (/F$/.test(label)) return 'full + WAL';
  return null;
}

/** True when the runbook target opens in a new tab (absolute http(s) URL); otherwise it is a repo path to show. */
export function isAbsoluteUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export const backupKeys = {
  all: ['admin', 'backups'] as const,
  overview: ['admin', 'backups', 'overview'] as const,
  runs: (filters: BackupRunFilters) => ['admin', 'backups', 'runs', filters] as const,
  drills: ['admin', 'backups', 'drills'] as const,
  drill: (id: string) => ['admin', 'backups', 'drills', 'detail', id] as const,
};

export const BACKUP_POLL_MS = 60_000;
export const DEFAULT_RUNBOOK = 'docs/deployment/BACKUP-RESTORE.md';
