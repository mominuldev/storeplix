import {
  RESTORE_DRILL_CHECK_KEYS,
  RESTORE_DRILL_CHECK_LABELS,
  restoreDrillReference,
  type BackupOverview,
  type BackupPolicy,
  type BackupRun,
  type BackupRunListMeta,
  type BackupSummary,
  type HealthComponent,
  type RestoreDrill,
  type RestoreDrillListMeta,
  type RestoreDrillSummary,
} from '@storeplix/types';
import { component } from '../fixtures';

// PHASE-9B fixtures (shapes from packages/types; mirrors `backups:fake --scenario=healthy|degraded|down|never`).
const NOW = Date.now();
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const H = 60;
const D = 24 * H;

export function backupPolicy(overrides: Partial<BackupPolicy> = {}): BackupPolicy {
  return {
    mode: 'pgbackrest',
    schedule: {
      full: 'Sunday 02:00',
      differential: 'Daily 02:00 except Sunday',
      wal_archive_timeout_seconds: 30,
    },
    timezone: 'Asia/Dhaka',
    retention_days: 14,
    encryption: true,
    repository: {
      type: 's3',
      bucket: 'storeplix-backups-prod',
      region: 'ap-southeast-1',
    },
    targets: { rpo_seconds: 300, rto_seconds: 3600 },
    drill_interval_days: 30,
    drill_overdue_after_days: 35,
    report_interval_minutes: 15,
    thresholds: { base_backup_max_age_hours: 26, wal_max_lag_minutes: 10 },
    object_storage: {
      versioning: true,
      noncurrent_days: 30,
      replicated: false,
    },
    redis: { persistence: 'aof everysec', backed_up: false },
    ...overrides,
  };
}

export function backupSummary(overrides: Partial<BackupSummary> = {}): BackupSummary {
  return {
    status: 'operational',
    status_reasons: [],
    mode: 'pgbackrest',
    monitored: true,
    configured: true,
    recovery_window: { earliest_at: iso(14 * D), latest_at: iso(0), days: 14 },
    last_full: {
      id: 'RUNF',
      label: '20261129-020001F',
      started_at: iso(8 * H + 34),
      finished_at: iso(8 * H),
      duration_seconds: 34 * 60,
      size_bytes: 19_756_849_561,
    },
    last_differential: {
      id: 'RUND',
      label: '20261122-020001F_20261128-020002D',
      started_at: iso(D + 6),
      finished_at: iso(D),
      duration_seconds: 6 * 60,
      size_bytes: 1_288_490_189,
    },
    wal: {
      state: 'ok',
      last_archived_at: new Date(NOW - 12_000).toISOString(),
      lag_seconds: 18,
      failures_24h: 0,
      last_failure_message: null,
    },
    repository: {
      size_bytes: 103_402_242_867,
      full_count: 3,
      differential_count: 12,
      wal_size_bytes: 44_774_514_278,
      encrypted: true,
    },
    last_drill: {
      id: 'DR4',
      number: 4,
      started_at: iso(11 * D),
      duration_seconds: 42 * 60,
      result: 'passed',
      checks_passed: 12,
      checks_total: 12,
    },
    drill_overdue_days: null,
    next_drill_due_at: iso(-19 * D),
    reported_at: iso(5),
    stale: false,
    ...overrides,
  };
}

export function backupOverview(overrides: Partial<BackupOverview> = {}, summary: Partial<BackupSummary> = {}): BackupOverview {
  return {
    summary: backupSummary(summary),
    policy: backupPolicy(),
    alert_rules: [
      {
        key: 'backup_stale',
        name: 'Base backup age',
        condition: 'No successful base backup for 26 h',
        state: 'ok',
        firing_components: [],
        since: null,
      },
      {
        key: 'wal_archive_stale',
        name: 'WAL archiving',
        condition: 'WAL not archived for 10 min or archiving failing',
        state: 'ok',
        firing_components: [],
        since: null,
      },
      {
        key: 'restore_drill_overdue',
        name: 'Restore drill',
        condition: 'No passed restore drill for 35 days',
        state: 'ok',
        firing_components: [],
        since: null,
      },
    ],
    open_incidents: [],
    runbook_url: 'docs/deployment/BACKUP-RESTORE.md',
    ...overrides,
  };
}

export function backupRun(overrides: Partial<BackupRun> = {}): BackupRun {
  return {
    id: 'RUN1',
    kind: 'full',
    label: '20261129-020001F',
    description: null,
    started_at: iso(8 * H + 34),
    finished_at: iso(8 * H),
    duration_seconds: 34 * 60,
    size_bytes: 19_756_849_561,
    status: 'succeeded',
    error: null,
    ...overrides,
  };
}

export const runsPage: BackupRun[] = [
  backupRun({
    id: 'RUN0',
    kind: 'archive_check',
    label: null,
    description: 'WAL archive reachable and current',
    started_at: iso(10),
    finished_at: iso(10),
    duration_seconds: 4,
    size_bytes: null,
  }),
  backupRun(),
  backupRun({
    id: 'RUN2',
    kind: 'expire',
    label: null,
    description: 'Removed backups older than 14 days',
    duration_seconds: 12,
    size_bytes: -19_220_115_046,
  }),
  backupRun({
    id: 'RUN3',
    kind: 'differential',
    label: '20261122-020001F_20261127-020002D',
    started_at: iso(2 * D),
    finished_at: iso(2 * D - 1),
    duration_seconds: 60,
    size_bytes: null,
    status: 'failed',
    error: 'S3 upload timed out after 3 retries',
  }),
];

export function runsMeta(overrides: Partial<BackupRunListMeta> = {}): BackupRunListMeta {
  return {
    next_cursor: null,
    prev_cursor: null,
    per_page: 25,
    total: runsPage.length,
    ...overrides,
  };
}

export function drillSummary(overrides: Partial<RestoreDrillSummary> = {}): RestoreDrillSummary {
  const number = overrides.number ?? 4;
  return {
    id: `DR${number}`,
    number,
    reference: restoreDrillReference(number),
    started_at: iso(11 * D),
    finished_at: iso(11 * D - 42),
    target_time: iso(11 * D + 35),
    run_by: 'Tanvir Hasan',
    host: 'drill-01',
    durations: {
      restore_seconds: 18 * 60,
      wal_replay_seconds: 9 * 60,
      verify_seconds: 15 * 60,
      total_seconds: 42 * 60,
    },
    target_seconds: 3600,
    result: 'passed',
    checks_passed: 12,
    checks_total: 12,
    ...overrides,
  };
}

export const drillsPage: RestoreDrillSummary[] = [
  drillSummary(),
  drillSummary({
    number: 3,
    run_by: 'Sadia Ahmed',
    durations: {
      restore_seconds: 30 * 60,
      wal_replay_seconds: 20 * 60,
      verify_seconds: 15 * 60,
      total_seconds: 68 * 60,
    },
  }),
  drillSummary({
    number: 2,
    run_by: 'Nusrat Jahan',
    result: 'failed',
    checks_passed: 11,
  }),
];

export function drillsMeta(overrides: Partial<RestoreDrillListMeta> = {}): RestoreDrillListMeta {
  return {
    next_cursor: null,
    prev_cursor: null,
    per_page: 25,
    total: drillsPage.length,
    ...overrides,
  };
}

export function drill(overrides: Partial<RestoreDrill> = {}, failedKey?: (typeof RESTORE_DRILL_CHECK_KEYS)[number]): RestoreDrill {
  const base = drillSummary(overrides);
  return {
    ...base,
    restored_from_label: '20261115-020001F_20261117-020002D',
    recovered_to: base.target_time,
    checks: RESTORE_DRILL_CHECK_KEYS.map((key) => ({
      key,
      label: RESTORE_DRILL_CHECK_LABELS[key],
      passed: key !== failedKey,
      detail: key === failedKey ? 'orders 12% below source at target time' : key === 'migrations_current' ? '142 of 142' : null,
    })),
    notes: 'Clean run. WAL replay took 9 min.\nScratch host destroyed at 03:14.',
    release: 'abc1234',
    report_source: 'infrastructure/backup/restore-drill.sh',
    received_at: base.finished_at,
    ...(failedKey ? { result: 'failed' as const, checks_passed: 11 } : {}),
    ...overrides,
  };
}

/** The `backups` health card in each Figma state (2157:12447). */
export function backupsComponent(status: HealthComponent['status']): HealthComponent {
  const metric = (key: string, label: string, value: number | null, tone: 'default' | 'warning' | 'danger' = 'default') => ({
    key,
    label,
    value,
    unit: 'seconds_ago' as const,
    tone,
  });
  const by = {
    operational: {
      reason: null,
      days: 14,
      base: 8 * 3600,
      wal: 18,
      drill: 11 * 86400,
      drillResult: 'passed' as const,
      tones: ['default', 'default', 'default'] as const,
    },
    degraded: {
      reason: 'Last backup 31 h ago · Restore drill overdue (41 days)',
      days: 14,
      base: 31 * 3600,
      wal: 22,
      drill: 41 * 86400,
      drillResult: 'passed' as const,
      tones: ['warning', 'default', 'warning'] as const,
    },
    down: {
      reason: 'WAL archiving failing · 37 failures in 24 h',
      days: 9,
      base: 8 * 3600,
      wal: 2 * 3600 + 14 * 60,
      drill: 11 * 86400,
      drillResult: 'passed' as const,
      tones: ['default', 'danger', 'default'] as const,
    },
    unknown: {
      reason: 'No backup report yet',
      days: null,
      base: null,
      wal: null,
      drill: null,
      drillResult: null,
      tones: ['default', 'default', 'default'] as const,
    },
  }[status];
  return component('backups', {
    subtitle: 'Base backups · WAL · PITR',
    status,
    status_reason: by.reason,
    metrics: [
      metric('base_backup_age', 'Last base backup', by.base, by.tones[0]),
      metric('wal_lag', 'WAL archive lag', by.wal, by.tones[1]),
      metric('last_drill', 'Last restore drill', by.drill, by.tones[2]),
    ],
    backup: {
      recovery_window_days: by.days,
      last_drill_result: by.drillResult,
    },
  });
}
