<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Domain\Backups\Models\BackupRun;
use App\Domain\Backups\Models\RestoreDrill;
use Carbon\CarbonInterface;

/**
 * PHASE-9B §7 / openapi 1.29.0: BackupRun, BackupRef, RestoreDrillSummary, RestoreDrill, BackupSummary and BackupPolicy
 * (mirrors of @storeplix/types). The policy comes from config only: bucket and region in full (Q404); the endpoint,
 * keys and cipher passphrase are not in config and never appear here (S370).
 */
final class BackupPresenter
{
    /** @return array<string, mixed> BackupRun */
    public static function run(BackupRun $r): array
    {
        return [
            'id' => $r->id,
            'kind' => $r->kind,
            'label' => $r->label,
            'description' => self::description($r),
            'started_at' => self::time($r->started_at),
            'finished_at' => self::time($r->finished_at),
            'duration_seconds' => $r->duration_seconds,
            'size_bytes' => $r->size_bytes,
            'status' => $r->status,
            'error' => $r->error,
        ];
    }

    /** §4.2: fixed text for runs without a label. */
    public static function description(BackupRun $r): ?string
    {
        if ($r->label !== null) {
            return null;
        }

        return match ($r->kind) {
            'expire' => 'Expired backups older than '.(int) config('backups.retention_days', 14).' days',
            'archive_check' => 'WAL archive round trip',
            default => null,
        };
    }

    /** @return array<string, mixed>|null BackupRef */
    public static function ref(?BackupRun $r): ?array
    {
        return $r === null ? null : [
            'id' => $r->id,
            'label' => $r->label,
            'started_at' => self::time($r->started_at),
            'finished_at' => self::time($r->finished_at),
            'duration_seconds' => $r->duration_seconds,
            'size_bytes' => $r->size_bytes,
        ];
    }

    /** @return array<string, mixed> RestoreDrillSummary */
    public static function drillSummary(RestoreDrill $d): array
    {
        return [
            'id' => $d->id,
            'number' => $d->number,
            'reference' => RestoreDrill::reference($d->number),
            'started_at' => self::time($d->started_at),
            'finished_at' => self::time($d->finished_at),
            'target_time' => self::time($d->target_time),
            'run_by' => $d->run_by,
            'host' => $d->host,
            'durations' => [
                'restore_seconds' => $d->restore_seconds,
                'wal_replay_seconds' => $d->wal_replay_seconds,
                'verify_seconds' => $d->verify_seconds,
                'total_seconds' => $d->total_seconds,
            ],
            'target_seconds' => $d->rto_seconds,
            'result' => $d->result,
            'checks_passed' => $d->checks_passed,
            'checks_total' => $d->checks_total,
        ];
    }

    /** @return array<string, mixed> RestoreDrill */
    public static function drill(RestoreDrill $d): array
    {
        $checks = [];
        foreach ((array) $d->checks as $c) {
            $key = (string) ($c['key'] ?? '');
            $checks[] = [
                'key' => $key,
                'label' => RestoreDrill::CHECKS[$key] ?? $key,
                'passed' => (bool) ($c['passed'] ?? false),
                'detail' => isset($c['detail']) && is_string($c['detail']) ? $c['detail'] : null,
            ];
        }

        return self::drillSummary($d) + [
            'restored_from_label' => $d->restored_from_label,
            'recovered_to' => self::time($d->recovered_to),
            'checks' => $checks,
            'notes' => $d->notes,
            'release' => $d->release,
            'report_source' => RestoreDrill::REPORT_SOURCE,
            'received_at' => self::time($d->created_at),
        ];
    }

    /**
     * @param  array<string, mixed>  $f  BackupHealth::facts()
     * @return array<string, mixed> BackupSummary
     */
    public static function summary(array $f): array
    {
        [$status, $reasons] = BackupHealth::evaluate($f);
        $window = BackupHealth::recoveryWindow($f);
        $snap = $f['newest_snapshot'];
        $last = $f['last_drill'];
        $passed = $f['last_passed_drill'];
        $now = $f['now'];
        $overdue = null;
        if ($passed !== null) {
            $days = BackupHealth::drillAgeDays($passed, $now);
            $overdue = $days > BackupHealth::drillOverdueDays() ? $days : null;
        }
        $wal = $f['wal'];

        return [
            'status' => $status,
            'status_reasons' => $reasons,
            'mode' => $f['mode'],
            'monitored' => BackupHealth::monitored(),
            'configured' => $f['configured'],
            'recovery_window' => [
                'earliest_at' => self::time($window['earliest_at']),
                'latest_at' => self::time($window['latest_at']),
                'days' => $window['days'],
            ],
            'last_full' => self::ref($f['last_full']),
            'last_differential' => self::ref($f['last_differential']),
            'wal' => [
                'state' => $wal['state'],
                'last_archived_at' => self::time($wal['last_archived_at']),
                'lag_seconds' => $wal['lag_seconds'],
                'failures_24h' => $wal['failures_24h'],
                'last_failure_message' => $wal['last_failure_message'],
            ],
            'repository' => [
                'size_bytes' => $snap?->repo_size_bytes,
                'full_count' => $snap?->full_count,
                'differential_count' => $snap?->differential_count,
                'wal_size_bytes' => $snap?->wal_size_bytes,
                'encrypted' => $snap !== null ? $snap->encrypted : (bool) config('backups.repository.encrypted', true),
            ],
            'last_drill' => $last === null ? null : [
                'id' => $last->id,
                'number' => $last->number,
                'started_at' => self::time($last->started_at),
                'duration_seconds' => $last->total_seconds,
                'result' => $last->result,
                'checks_passed' => $last->checks_passed,
                'checks_total' => $last->checks_total,
            ],
            'drill_overdue_days' => $overdue,
            'next_drill_due_at' => $passed !== null ? self::time($passed->finished_at->addDays((int) config('backups.drill_interval_days', 30))) : null,
            'reported_at' => self::time($f['reported_at']),
            'stale' => $f['stale'],
        ];
    }

    /** @return array<string, mixed> BackupPolicy (config only) */
    public static function policy(): array
    {
        $c = (array) config('backups');

        return [
            'mode' => BackupHealth::mode(),
            'schedule' => [
                'full' => (string) ($c['schedule']['full'] ?? 'Sunday 02:00'),
                'differential' => (string) ($c['schedule']['differential'] ?? 'Daily 02:00 except Sunday'),
                'wal_archive_timeout_seconds' => (int) ($c['schedule']['wal_archive_timeout_seconds'] ?? 60),
            ],
            'timezone' => (string) ($c['timezone'] ?? 'Asia/Dhaka'),
            'retention_days' => (int) ($c['retention_days'] ?? 14),
            'encryption' => (bool) ($c['repository']['encrypted'] ?? true),
            'repository' => [
                'type' => (string) ($c['repository']['type'] ?? 's3'),
                'bucket' => is_string($c['repository']['bucket'] ?? null) && $c['repository']['bucket'] !== '' ? $c['repository']['bucket'] : null,
                'region' => is_string($c['repository']['region'] ?? null) && $c['repository']['region'] !== '' ? $c['repository']['region'] : null,
            ],
            'targets' => [
                'rpo_seconds' => (int) ($c['targets']['rpo_seconds'] ?? 300),
                'rto_seconds' => (int) ($c['targets']['rto_seconds'] ?? 3600),
            ],
            'drill_interval_days' => (int) ($c['drill_interval_days'] ?? 30),
            'drill_overdue_after_days' => BackupHealth::drillOverdueDays(),
            'report_interval_minutes' => (int) ($c['report_interval_minutes'] ?? 15),
            'thresholds' => [
                'base_backup_max_age_hours' => BackupHealth::maxAgeHours(),
                'wal_max_lag_minutes' => BackupHealth::walMaxLagMinutes(),
            ],
            'object_storage' => [
                'versioning' => (bool) ($c['object_storage']['versioning'] ?? true),
                'noncurrent_days' => (int) ($c['object_storage']['noncurrent_days'] ?? 30),
                'replicated' => (bool) ($c['object_storage']['replicated'] ?? false),
            ],
            'redis' => ['persistence' => (string) ($c['redis']['persistence'] ?? 'AOF everysec'), 'backed_up' => false],
        ];
    }

    public static function time(?CarbonInterface $t): ?string
    {
        return $t?->utc()->toIso8601ZuluString();
    }
}
