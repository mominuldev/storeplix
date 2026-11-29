<?php

declare(strict_types=1);

/*
 * PHASE-9B-CONTRACT (ADR 0032): backups, PITR, restore drills. Schedule strings, retention, targets and intervals are
 * constants (P9B-3 – P9B-5, P9B-17); the repository fields are display only (bucket and region shown in full, Q404) —
 * keys, the endpoint URL and the cipher passphrase never reach this file (they live on the backup host).
 */

$num = static fn (string $key, int $default): int => is_numeric(env($key)) ? (int) env($key) : $default;
$bool = static fn (string $key, bool $default): bool => filter_var(env($key, $default ? 'true' : 'false'), FILTER_VALIDATE_BOOL);

return [
    // P9B-10: the `backups` health component (and its rules) only when monitored (false locally, true in production).
    'monitored' => $bool('BACKUPS_MONITORED', false),

    // P9B-2 / Q410: pgbackrest (self-run Postgres 16 + pgBackRest) or managed (provider PITR; only drills are reported).
    'mode' => in_array(env('BACKUPS_MODE', 'pgbackrest'), ['pgbackrest', 'managed'], true) ? (string) env('BACKUPS_MODE', 'pgbackrest') : 'pgbackrest',

    // P9B-7: bearer for POST /internal/backups/* (empty = the endpoints answer 404; ≥ 32 chars in production, S365).
    'report_token' => (string) env('BACKUP_REPORT_TOKEN', ''),

    'runbook_url' => (string) (env('BACKUPS_RUNBOOK_URL') ?: 'docs/deployment/BACKUP-RESTORE.md'),

    // P9B-4 (Asia/Dhaka).
    'timezone' => 'Asia/Dhaka',
    'schedule' => [
        'full' => 'Sunday 02:00',
        'differential' => 'Daily 02:00 except Sunday',
        'wal_archive_timeout_seconds' => 60,
    ],

    // P9B-5 / P9B-3.
    'retention_days' => 14,
    'targets' => ['rpo_seconds' => 300, 'rto_seconds' => 3600],

    // P9B-9 / P9B-17.
    'report_interval_minutes' => 15,
    'drill_interval_days' => 30,

    // P9B-11 / P9B-12 thresholds (the same env vars as the alert rules in config/observability.php).
    'thresholds' => [
        'base_backup_max_age_hours' => $num('OBSERVABILITY_ALERT_BACKUP_MAX_AGE_HOURS', 26),
        'wal_max_lag_minutes' => $num('OBSERVABILITY_ALERT_WAL_MAX_LAG_MINUTES', 10),
        'drill_overdue_after_days' => $num('OBSERVABILITY_ALERT_DRILL_MAX_AGE_DAYS', 35),
    ],

    // P9B-6 (display only).
    'repository' => [
        'type' => (string) (env('BACKUP_REPO_TYPE') ?: 's3'),
        'bucket' => env('BACKUP_REPO_BUCKET') ?: null,
        'region' => env('BACKUP_REPO_REGION') ?: null,
        'encrypted' => $bool('BACKUP_REPO_ENCRYPTED', true),
    ],

    // P9B-19 (display only).
    'object_storage' => [
        'versioning' => $bool('BACKUP_MEDIA_VERSIONING', true),
        'noncurrent_days' => $num('BACKUP_MEDIA_NONCURRENT_DAYS', 30),
        'replicated' => $bool('BACKUP_MEDIA_REPLICATED', false),
    ],

    // P9B-18.
    'redis' => ['persistence' => 'AOF everysec', 'backed_up' => false],

    // P9B-9: the live WAL read (pg_stat_archiver on the platform connection, pgsql + pgbackrest only). `snapshot`
    // forces the backup host's snapshots (tests on Postgres, where archiving is off).
    'wal_source' => in_array(env('BACKUPS_WAL_SOURCE', 'auto'), ['auto', 'snapshot'], true) ? (string) env('BACKUPS_WAL_SOURCE', 'auto') : 'auto',

    // §8.3 prune.
    'prune' => ['archive_check_days' => 90, 'status_days' => 7],

    // §8.2 check 9: the extensions the migrations create (VERIFY: `CREATE EXTENSION` in database/migrations).
    'extensions' => ['pg_trgm'],

    // §8.2 check 4: tables that must not be empty after a restore.
    'row_count_tables' => ['tenants', 'stores', 'users', 'products', 'orders', 'audit_logs'],

    // P9B-23: `backups:fake` flag file (refused in production by the boot check); null = storage/framework.
    'fake_flag_path' => null,
];
