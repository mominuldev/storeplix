<?php

declare(strict_types=1);

namespace Tests\Support;

use App\Domain\Backups\BackupReports;
use App\Domain\Backups\Models\RestoreDrill;
use App\Domain\Tenancy\Support\PlatformDb;
use Carbon\CarbonImmutable;
use Illuminate\Support\Str;

/** Phase 9b helpers: backup runs, restore drills and status snapshots written straight into the platform tables. */
trait BackupFixtures
{
    protected function monitorBackups(bool $on = true): void
    {
        // snapshot WAL source: on Postgres the live pg_stat_archiver would read "archiving off".
        config(['backups.monitored' => $on, 'backups.wal_source' => 'snapshot', 'backups.mode' => 'pgbackrest']);
    }

    protected function addRun(string $kind, string $status, int $finishedAgoSeconds, ?string $label = null, ?int $size = 1024, ?string $error = null): string
    {
        $finish = CarbonImmutable::now()->subSeconds($finishedAgoSeconds);
        $start = $finish->subMinutes(5);
        $id = strtolower((string) Str::ulid());
        PlatformDb::connection()->table('backup_runs')->insert([
            'id' => $id, 'run_id' => 'test:'.$id, 'kind' => $kind, 'status' => $status,
            'label' => $label ?? (in_array($kind, ['full', 'differential'], true) && $status === 'succeeded' ? $start->format('Ymd-His').($kind === 'full' ? 'F' : 'D') : null),
            'size_bytes' => $size, 'error' => $error, 'reporter' => 'db-1', 'tool_version' => '2.54.0',
            'started_at' => $start, 'finished_at' => $finish, 'duration_seconds' => 300, 'created_at' => $finish,
        ]);

        return $id;
    }

    protected function addDrill(string $result, int $finishedAgoDays, int $total = 2400, int $extraSeconds = 3600): string
    {
        $finish = CarbonImmutable::now()->subDays($finishedAgoDays)->subSeconds($extraSeconds);
        $start = $finish->subSeconds($total);
        $id = strtolower((string) Str::ulid());
        $checks = [];
        foreach (array_keys(RestoreDrill::CHECKS) as $key) {
            $checks[] = ['key' => $key, 'passed' => $result === 'passed' || $key !== 'row_counts_sane', 'detail' => null];
        }
        $db = PlatformDb::connection();
        $db->table('restore_drills')->insert([
            'id' => $id, 'run_id' => 'test:'.$id, 'number' => BackupReports::nextNumber($db),
            'started_at' => $start, 'finished_at' => $finish, 'target_time' => $start->subMinutes(30), 'result' => $result,
            'run_by' => 'Tester', 'host' => 'drill-vm-1', 'restored_from_label' => '20261101-200001F', 'recovered_to' => $start->subMinutes(30),
            'restore_seconds' => 1000, 'wal_replay_seconds' => 300, 'verify_seconds' => 100, 'total_seconds' => $total, 'rto_seconds' => 3600,
            'within_rto' => $total <= 3600, 'checks' => json_encode($checks), 'checks_passed' => $result === 'passed' ? 12 : 11, 'checks_total' => 12,
            'notes' => null, 'release' => 'abc1234', 'created_at' => $finish,
        ]);

        return $id;
    }

    /** @param array<string, mixed>|null $archiver */
    protected function addSnapshot(int $agoSeconds, ?array $archiver = [], int $size = 9_000_000_000): void
    {
        $at = CarbonImmutable::now()->subSeconds($agoSeconds);
        if ($archiver !== null) {
            $archiver += ['last_archived_at' => $at->subSeconds(30)->toIso8601ZuluString(), 'last_archived_wal' => '00000001000000A3000000C1',
                'failed_count' => 3, 'last_failed_at' => null, 'last_failed_wal' => null, 'archive_mode' => 'on'];
        }
        PlatformDb::connection()->table('backup_status_reports')->insert([
            'id' => strtolower((string) Str::ulid()), 'reported_at' => $at, 'reporter' => 'db-1',
            'earliest_recovery_at' => $at->subDays(14), 'latest_recovery_at' => $at->subSeconds(30),
            'repo_size_bytes' => $size, 'full_count' => 3, 'differential_count' => 15, 'wal_size_bytes' => 2_000_000_000, 'encrypted' => true,
            'archiver' => $archiver !== null ? json_encode($archiver) : null, 'created_at' => $at,
        ]);
    }

    /** A healthy backup host: fresh differential, older full, check ok, a passed drill 10 days ago, a fresh snapshot. */
    protected function healthyBackups(): void
    {
        $this->addRun('full', 'succeeded', 3 * 86400);
        $this->addRun('differential', 'succeeded', 5 * 3600);
        $this->addRun('archive_check', 'succeeded', 1800, null, null);
        $this->addDrill('passed', 10);
        $this->addSnapshot(60);
    }
}
