<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Domain\Backups\Models\BackupRun;
use App\Domain\Backups\Models\BackupStatusReport;
use App\Domain\Backups\Models\RestoreDrill;
use Carbon\CarbonImmutable;
use Throwable;

/**
 * PHASE-9B §5 (P9B-9 – P9B-11, P9B-17): one place that turns the reported runs, drills and status snapshots (plus the
 * live `pg_stat_archiver` read) into the `backups` health state, the admin `BackupSummary`, the alert-rule inputs and
 * the gauges — so card, page, rules and metrics always agree. Reads on the platform connection; reasons are fixed
 * strings only (P9A-33): never server text, hosts or bucket names.
 */
class BackupHealth
{
    public const WAL_SEGMENT_PATTERN = '/^[0-9A-F]{24}$/';

    public static function monitored(): bool
    {
        return (bool) config('backups.monitored', false);
    }

    public static function mode(): string
    {
        return config('backups.mode') === 'managed' ? 'managed' : 'pgbackrest';
    }

    public static function maxAgeHours(): int
    {
        return (int) config('backups.thresholds.base_backup_max_age_hours', 26);
    }

    public static function walMaxLagMinutes(): int
    {
        return (int) config('backups.thresholds.wal_max_lag_minutes', 10);
    }

    public static function drillOverdueDays(): int
    {
        return (int) config('backups.thresholds.drill_overdue_after_days', 35);
    }

    public static function staleAfterSeconds(): int
    {
        return 2 * (int) config('backups.report_interval_minutes', 15) * 60;
    }

    /**
     * Everything the rules need, read once.
     *
     * @return array{now: CarbonImmutable, mode: string, configured: bool, last_success_base: BackupRun|null, last_base_attempt: BackupRun|null,
     *     last_full: BackupRun|null, last_differential: BackupRun|null, last_archive_check: BackupRun|null, last_drill: RestoreDrill|null,
     *     last_passed_drill: RestoreDrill|null, newest_snapshot: BackupStatusReport|null, reported_at: CarbonImmutable|null, stale: bool,
     *     wal: array{state: string, last_archived_at: CarbonImmutable|null, lag_seconds: int|null, failures_24h: int|null, last_failure_message: string|null}}
     */
    public function facts(?CarbonImmutable $now = null): array
    {
        $now ??= CarbonImmutable::now();
        $runs = fn () => BackupsDb::query(BackupRun::class)->orderByDesc('finished_at')->orderByDesc('id');
        $drills = fn () => BackupsDb::query(RestoreDrill::class)->orderByDesc('started_at')->orderByDesc('id');

        $lastSuccessBase = $runs()->whereIn('kind', BackupRun::BASE_KINDS)->where('status', 'succeeded')->first();
        $lastBaseAttempt = $runs()->whereIn('kind', BackupRun::BASE_KINDS)->first();
        $lastFull = $runs()->where('kind', 'full')->where('status', 'succeeded')->first();
        $lastDiff = $runs()->where('kind', 'differential')->where('status', 'succeeded')->first();
        $lastCheck = $runs()->where('kind', 'archive_check')->first();
        $newestRun = $runs()->first(['created_at']);
        $lastDrill = $drills()->first();
        $lastPassed = $drills()->where('result', 'passed')->first();
        $snapshots = BackupsDb::query(BackupStatusReport::class)->where('reported_at', '>=', $now->subDay())->orderBy('reported_at')->get()->all();
        $newestSnapshot = $snapshots !== [] ? end($snapshots) : BackupsDb::query(BackupStatusReport::class)->orderByDesc('reported_at')->first();

        $configured = $newestRun !== null || $lastDrill !== null || $newestSnapshot !== null;
        // pgbackrest: only the backup host's own reports count. A drill comes from another machine (the drill VM), so it
        // must not make a silent backup host look fresh. Managed mode reports nothing but drills, so they count there.
        $times = array_filter([$newestRun?->created_at, self::mode() === 'managed' ? $lastDrill?->created_at : null, $newestSnapshot?->reported_at]);
        $reportedAt = null;
        foreach ($times as $t) {
            $reportedAt = $reportedAt === null || $t->gt($reportedAt) ? CarbonImmutable::instance($t) : $reportedAt;
        }
        // Managed mode reports drills only (monthly): staleness applies only once the host sends snapshots.
        $staleApplies = self::mode() === 'pgbackrest' || $newestSnapshot !== null;
        $stale = $configured && $staleApplies && $reportedAt !== null && $now->getTimestamp() - $reportedAt->getTimestamp() > self::staleAfterSeconds();

        return [
            'now' => $now,
            'mode' => self::mode(),
            'configured' => $configured,
            'last_success_base' => $lastSuccessBase,
            'last_base_attempt' => $lastBaseAttempt,
            'last_full' => $lastFull,
            'last_differential' => $lastDiff,
            'last_archive_check' => $lastCheck,
            'last_drill' => $lastDrill,
            'last_passed_drill' => $lastPassed,
            'newest_snapshot' => $newestSnapshot,
            'reported_at' => $reportedAt,
            'stale' => $stale,
            'wal' => $this->wal($now, $snapshots, $newestSnapshot),
        ];
    }

    /**
     * P9B-11: status + every reason, worst first.
     *
     * @param  array<string, mixed>  $f  facts()
     * @return array{0: string, 1: list<string>}
     */
    public static function evaluate(array $f): array
    {
        if (! $f['configured']) {
            return ['unknown', ['No backup report yet']];
        }
        $now = $f['now'];
        $down = [];
        $degraded = [];
        if ($f['mode'] === 'pgbackrest') {
            $base = $f['last_success_base'];
            $baseAge = $base !== null ? $now->getTimestamp() - $base->finished_at->getTimestamp() : null;
            if ($base === null) {
                $down[] = 'No successful backup';
            } elseif ($baseAge > self::maxAgeHours() * 3600) {
                $down[] = 'Last backup '.intdiv($baseAge, 3600).' h ago';
            }
            $wal = $f['wal'];
            if ($wal['state'] === 'failing') {
                $down[] = 'WAL archiving failing'.($wal['failures_24h'] !== null && $wal['failures_24h'] > 0 ? ' · '.$wal['failures_24h'].' failures in 24 h' : '');
            } elseif ($wal['state'] === 'off') {
                $down[] = 'WAL archiving off';
            } elseif ($wal['state'] === 'stale') {
                $down[] = 'WAL archived '.self::ago((int) $wal['lag_seconds']).' ago';
            }
        }
        if ($f['stale']) {
            $degraded[] = 'No report from the backup host for '.self::ago($now->getTimestamp() - $f['reported_at']->getTimestamp());
        }
        if ($f['mode'] === 'pgbackrest') {
            $attempt = $f['last_base_attempt'];
            if ($attempt !== null && $attempt->status === 'failed' && $f['last_success_base'] !== null
                && $now->getTimestamp() - $f['last_success_base']->finished_at->getTimestamp() <= self::maxAgeHours() * 3600) {
                $degraded[] = 'Last backup failed';
            }
            if ($f['last_archive_check'] !== null && $f['last_archive_check']->status === 'failed') {
                $degraded[] = 'Last archive check failed';
            }
        }
        $passed = $f['last_passed_drill'];
        if ($passed === null) {
            $degraded[] = 'No restore drill yet';
        } else {
            if (self::drillOverdue($passed, $now)) {
                $degraded[] = 'Restore drill overdue ('.self::drillAgeDays($passed, $now).' days)';
            }
        }
        if ($f['last_drill'] !== null && $f['last_drill']->result === 'failed') {
            $degraded[] = 'Last restore drill failed';
        }
        $reasons = [...$down, ...$degraded];

        return [$down !== [] ? 'down' : ($degraded !== [] ? 'degraded' : 'operational'), $reasons];
    }

    /** @return array{status: string, reason: string|null, metrics: array<string, mixed>} the `backups` component (InternalChecks) */
    public function state(?CarbonImmutable $now = null): array
    {
        $f = $this->facts($now);
        [$status, $reasons] = self::evaluate($f);
        $now = $f['now'];
        $window = self::recoveryWindow($f);

        return [
            'status' => $status,
            'reason' => $status === 'operational' ? null : ($reasons[0] ?? null),
            'metrics' => [
                'base_backup_age_seconds' => $f['last_success_base'] !== null ? max(0, $now->getTimestamp() - $f['last_success_base']->finished_at->getTimestamp()) : null,
                'wal_lag_seconds' => $f['wal']['lag_seconds'],
                'last_drill_age_seconds' => $f['last_drill'] !== null ? max(0, $now->getTimestamp() - $f['last_drill']->finished_at->getTimestamp()) : null,
                'last_drill_result' => $f['last_drill']?->result,
                'recovery_window_days' => $window['days'],
            ],
        ];
    }

    /** Older than the threshold in exact seconds, like the Prometheus rule (exactly 35 d is not overdue, 1 s more is). */
    public static function drillOverdue(RestoreDrill $drill, CarbonImmutable $now, ?int $days = null): bool
    {
        return $now->getTimestamp() - $drill->finished_at->getTimestamp() > ($days ?? self::drillOverdueDays()) * 86400;
    }

    /** Whole days since a drill finished (display only: the threshold is drillOverdue()). */
    public static function drillAgeDays(RestoreDrill $drill, CarbonImmutable $now): int
    {
        return intdiv(max(0, $now->getTimestamp() - $drill->finished_at->getTimestamp()), 86400);
    }

    /**
     * Earliest restore point (oldest retained backup's start, from the newest snapshot) … latest archived WAL.
     *
     * @param  array<string, mixed>  $f
     * @return array{earliest_at: CarbonImmutable|null, latest_at: CarbonImmutable|null, days: float|null}
     */
    public static function recoveryWindow(array $f): array
    {
        $snap = $f['newest_snapshot'];
        $earliest = $snap?->earliest_recovery_at;
        $latest = $snap?->latest_recovery_at;
        $archived = $f['wal']['last_archived_at'];
        if ($archived !== null && ($latest === null || $archived->gt($latest)) && $earliest !== null) {
            $latest = $archived;
        }
        $days = $earliest !== null && $latest !== null ? round(max(0, $latest->getTimestamp() - $earliest->getTimestamp()) / 86400, 1) : null;

        return ['earliest_at' => $earliest, 'latest_at' => $latest, 'days' => $days];
    }

    /**
     * P9B-9 WAL state: fake (outside production) → live pg_stat_archiver (pgsql + pgbackrest) → newest snapshot ≤ 30 min
     * old → unknown. failures_24h = growth of the cumulative failed_count over 24 h (a counter reset counts from 0).
     *
     * @param  list<BackupStatusReport>  $snapshots  last 24 h, oldest first
     * @return array{state: string, last_archived_at: CarbonImmutable|null, lag_seconds: int|null, failures_24h: int|null, last_failure_message: string|null}
     */
    private function wal(CarbonImmutable $now, array $snapshots, ?BackupStatusReport $newest): array
    {
        $unknown = ['state' => 'unknown', 'last_archived_at' => null, 'lag_seconds' => null, 'failures_24h' => null, 'last_failure_message' => null];
        if (self::mode() !== 'pgbackrest') {
            return $unknown;
        }
        $data = BackupFakeFlag::wal($now);
        $live = $data !== null;
        if ($data === null && config('backups.wal_source', 'auto') === 'auto' && $this->liveWal()) {
            $data = $this->live();
            $live = $data !== null;
        }
        if ($data === null && $newest !== null && $newest->archiver !== null
            && $now->getTimestamp() - $newest->reported_at->getTimestamp() <= self::staleAfterSeconds()) {
            $data = self::fromSnapshot($newest->archiver);
        }

        $counts = [];
        foreach ($snapshots as $s) {
            if (is_numeric($s->archiver['failed_count'] ?? null)) {
                $counts[] = (int) $s->archiver['failed_count'];
            }
        }
        if ($live && $data['failed_count'] !== null) {
            $counts[] = $data['failed_count'];
        }
        $failures = null;
        if ($counts !== []) {
            $failures = 0;
            for ($i = 1, $n = count($counts); $i < $n; $i++) {
                $failures += $counts[$i] >= $counts[$i - 1] ? $counts[$i] - $counts[$i - 1] : $counts[$i];
            }
        }
        if ($data === null) {
            return ['failures_24h' => $failures] + $unknown;
        }

        $archived = $data['last_archived_at'];
        $failed = $data['last_failed_at'];
        $lag = $archived !== null ? max(0, $now->getTimestamp() - $archived->getTimestamp()) : null;
        $state = match (true) {
            $data['archive_mode'] === 'off' => 'off',
            $failed !== null && ($archived === null || $failed->gt($archived)) => 'failing',
            $lag === null => 'unknown',
            $lag > self::walMaxLagMinutes() * 60 => 'stale',
            default => 'ok',
        };
        $message = null;
        if ($failed !== null && $now->getTimestamp() - $failed->getTimestamp() <= 86400) {
            $segment = $data['last_failed_wal'];
            $message = is_string($segment) && preg_match(self::WAL_SEGMENT_PATTERN, $segment) === 1 ? 'Failed to archive '.$segment : 'Failed to archive a WAL segment';
        }

        return ['state' => $state, 'last_archived_at' => $archived, 'lag_seconds' => $lag, 'failures_24h' => $failures, 'last_failure_message' => $message];
    }

    protected function liveWal(): bool
    {
        return BackupsDb::pgsql();
    }

    protected function archiverRow(): ?object
    {
        return BackupsDb::connection()->selectOne("select last_archived_wal, last_archived_time, failed_count, last_failed_wal, last_failed_time, current_setting('archive_mode') as archive_mode from pg_stat_archiver");
    }

    /** @return array{archive_mode: string|null, last_archived_at: CarbonImmutable|null, last_archived_wal: string|null, failed_count: int|null, last_failed_at: CarbonImmutable|null, last_failed_wal: string|null}|null */
    protected function live(): ?array
    {
        try {
            $row = $this->archiverRow();
        } catch (Throwable) {
            return null;
        }
        if ($row === null) {
            return null;
        }
        $time = fn (mixed $v) => is_string($v) && $v !== '' ? CarbonImmutable::parse($v)->utc() : null;

        return [
            'archive_mode' => is_string($row->archive_mode ?? null) ? $row->archive_mode : null,
            'last_archived_at' => $time($row->last_archived_time ?? null),
            'last_archived_wal' => is_string($row->last_archived_wal ?? null) ? $row->last_archived_wal : null,
            'failed_count' => is_numeric($row->failed_count ?? null) ? (int) $row->failed_count : null,
            'last_failed_at' => $time($row->last_failed_time ?? null),
            'last_failed_wal' => is_string($row->last_failed_wal ?? null) ? $row->last_failed_wal : null,
        ];
    }

    /**
     * @param  array<string, mixed>  $a
     * @return array{archive_mode: string|null, last_archived_at: CarbonImmutable|null, last_archived_wal: string|null, failed_count: int|null, last_failed_at: CarbonImmutable|null, last_failed_wal: string|null}
     */
    private static function fromSnapshot(array $a): array
    {
        $time = fn (mixed $v) => is_string($v) && $v !== '' ? CarbonImmutable::parse($v)->utc() : null;

        return [
            'archive_mode' => is_string($a['archive_mode'] ?? null) ? $a['archive_mode'] : null,
            'last_archived_at' => $time($a['last_archived_at'] ?? null),
            'last_archived_wal' => is_string($a['last_archived_wal'] ?? null) ? $a['last_archived_wal'] : null,
            'failed_count' => is_numeric($a['failed_count'] ?? null) ? (int) $a['failed_count'] : null,
            'last_failed_at' => $time($a['last_failed_at'] ?? null),
            'last_failed_wal' => is_string($a['last_failed_wal'] ?? null) ? $a['last_failed_wal'] : null,
        ];
    }

    /** "42 min", "31 h", "3 days" */
    public static function ago(int $seconds): string
    {
        $seconds = max(0, $seconds);

        return match (true) {
            $seconds < 120 => $seconds.' s',
            $seconds < 7200 => intdiv($seconds, 60).' min',
            $seconds < 172800 => intdiv($seconds, 3600).' h',
            default => intdiv($seconds, 86400).' days',
        };
    }

    /**
     * §6.2 gauges (no tenant / host / bucket label; absent when unknown).
     *
     * @return array<string, list<array{0: array<string, string>, 1: float}>>
     */
    public function gauges(?CarbonImmutable $now = null): array
    {
        $out = ['backups_monitored' => [[[], self::monitored() ? 1.0 : 0.0]]];
        $f = $this->facts($now);
        $success = [];
        $failed = [];
        foreach (['full', 'differential', 'archive_check'] as $kind) {
            $newest = BackupsDb::query(BackupRun::class)->where('kind', $kind)->orderByDesc('finished_at')->orderByDesc('id')->first(['status', 'finished_at']);
            $ok = BackupsDb::query(BackupRun::class)->where('kind', $kind)->where('status', 'succeeded')->orderByDesc('finished_at')->orderByDesc('id')->first(['finished_at']);
            if ($ok !== null) {
                $success[] = [['kind' => $kind], (float) $ok->finished_at->getTimestamp()];
            }
            if ($newest !== null) {
                $failed[] = [['kind' => $kind], $newest->status === 'failed' ? 1.0 : 0.0];
            }
        }
        if ($f['last_passed_drill'] !== null) {
            $success[] = [['kind' => 'restore_drill'], (float) $f['last_passed_drill']->finished_at->getTimestamp()];
        }
        if ($f['last_drill'] !== null) {
            $failed[] = [['kind' => 'restore_drill'], $f['last_drill']->result === 'failed' ? 1.0 : 0.0];
        }
        $out['backup_last_success_timestamp_seconds'] = $success;
        $out['backup_last_run_failed'] = $failed;
        // Managed mode without snapshots reports monthly drills only: no gauge, or "report missing" would fire for weeks.
        $reports = $f['mode'] === 'pgbackrest' || $f['newest_snapshot'] !== null;
        $out['backup_last_report_timestamp_seconds'] = $reports && $f['reported_at'] !== null ? [[[], (float) $f['reported_at']->getTimestamp()]] : [];
        $out['wal_last_archived_timestamp_seconds'] = $f['wal']['last_archived_at'] !== null ? [[[], (float) $f['wal']['last_archived_at']->getTimestamp()]] : [];
        $out['wal_archive_failing'] = $f['wal']['state'] !== 'unknown' ? [[[], in_array($f['wal']['state'], ['failing', 'off'], true) ? 1.0 : 0.0]] : [];
        $out['backup_repo_size_bytes'] = $f['newest_snapshot'] !== null ? [[[], (float) $f['newest_snapshot']->repo_size_bytes]] : [];
        $out['restore_drill_duration_seconds'] = $f['last_passed_drill'] !== null ? [[[], (float) $f['last_passed_drill']->total_seconds]] : [];

        return $out;
    }
}
