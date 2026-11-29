<?php

declare(strict_types=1);

namespace App\Domain\Backups\Console;

use App\Domain\Backups\BackupFakeFlag;
use App\Domain\Backups\BackupOverview;
use App\Domain\Backups\BackupReports;
use App\Domain\Backups\BackupsDb;
use App\Domain\Backups\Models\RestoreDrill;
use App\Domain\Observability\Alerts\AlertEvaluator;
use App\Domain\Observability\Health\Checks\InternalChecks;
use App\Domain\Observability\Health\HealthReporter;
use App\Support\Observability\Keys;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;
use Throwable;

/**
 * PHASE-9B P9B-23 `backups:fake {--scenario=healthy|degraded|down|never} {--clear}` — dev and Playwright only (refused
 * in production, S376). Replaces the backup tables' rows with five weeks of runs (weekly full, daily differential,
 * hourly archive checks for the last two days, weekly expire), three drills (one failed), 24 h of status snapshots and
 * a fake WAL archiver state (the data flag, honoured only outside production). Then refreshes the `backups` component
 * and the alert rules so the card, page and incidents show the scenario at once (with BACKUPS_MONITORED=true).
 *
 *  - healthy: everything fresh; last drill passed 10 days ago.
 *  - degraded: the newest differential failed (an older success is fresh), the newest drill failed and the last passed
 *    one is 41 days old (overdue).
 *  - down: newest successful base backup 31 h old, WAL archiving failing (37 failures in 24 h).
 *  - never: no rows at all ("No backups reported yet").
 */
class BackupsFakeCommand extends Command
{
    public const SCENARIOS = ['healthy', 'degraded', 'down', 'never'];

    protected $signature = 'backups:fake {--scenario=healthy : healthy|degraded|down|never} {--clear : remove the fake rows and the data flag}';

    protected $description = 'Seed backup runs, drills and status snapshots for local demos and Playwright (never in production)';

    public function handle(): int
    {
        if ($this->laravel->environment('production')) {
            $this->error('backups:fake is not allowed in production.');

            return self::FAILURE;
        }
        if ($this->option('clear')) {
            $this->wipe();
            BackupFakeFlag::clear();
            $this->refresh();
            $this->info('Backup runs, drills, status snapshots and the fake WAL state removed.');

            return self::SUCCESS;
        }
        $scenario = (string) $this->option('scenario');
        if (! in_array($scenario, self::SCENARIOS, true)) {
            $this->error('--scenario must be one of: '.implode(', ', self::SCENARIOS));

            return self::FAILURE;
        }

        $now = CarbonImmutable::now()->startOfMinute();
        $this->wipe();
        if ($scenario === 'never') {
            BackupFakeFlag::clear();
            $this->refresh();
            $this->info('Scenario "never": no backup reports.');

            return self::SUCCESS;
        }
        $runs = $this->runs($scenario, $now);
        $this->drills($scenario, $now);
        $this->snapshots($scenario, $now);
        BackupFakeFlag::write($scenario, $scenario === 'down'
            ? ['archive_mode' => 'on', 'last_archived_offset_seconds' => 47 * 60, 'last_archived_wal' => '00000001000000A2000000F2',
                'failed_count' => 412, 'last_failed_offset_seconds' => 40, 'last_failed_wal' => '00000001000000A2000000F3']
            : ['archive_mode' => 'on', 'last_archived_offset_seconds' => 40, 'last_archived_wal' => '00000001000000A3000000C1',
                'failed_count' => 3, 'last_failed_offset_seconds' => 9 * 86400, 'last_failed_wal' => '00000001000000910000001E']);
        $this->refresh();
        $this->info("Scenario \"{$scenario}\": {$runs} runs, 3 drills and 24 h of status snapshots written.");

        return self::SUCCESS;
    }

    private function wipe(): void
    {
        $db = BackupsDb::connection();
        foreach (['backup_runs', 'restore_drills', 'backup_status_reports'] as $table) {
            $db->table($table)->delete();
        }
    }

    private function runs(string $scenario, CarbonImmutable $now): int
    {
        $rows = [];
        // Newest base backup: 5 h ago (healthy / degraded), 31 h ago (down); one per day back to five weeks.
        $newest = $now->subHours($scenario === 'down' ? 31 : 5);
        for ($day = 0; $day < 35; $day++) {
            $start = $newest->subDays($day)->subMinutes(14);
            $full = $day % 7 === 3;
            $size = $full ? 1_503_238_553 + $day * 7_340_032 : 41_943_040 + ($day * 2_097_152) % 31_457_280;
            $minutes = $full ? 14 : 3;
            $finish = $start->addMinutes($minutes)->addSeconds(12);
            $stamp = $start->format('Ymd-His');
            $label = $full ? $stamp.'F' : $newest->subDays($day + 1)->format('Ymd-His').'F_'.$stamp.'D';
            $rows[] = $this->runRow($full ? 'full' : 'differential', 'succeeded', $start, $finish, $label, $size);
            if ($day % 7 === 3) {
                $rows[] = $this->runRow('expire', 'succeeded', $finish, $finish->addSeconds(9), null, -1_288_490_188);
            }
        }
        if ($scenario === 'degraded') {
            $start = $now->subHours(2);
            $rows[] = $this->runRow('differential', 'failed', $start, $start->addMinutes(1), null, null,
                'ERROR: [082]: WAL segment 00000001000000A3000000B9 was not archived before the 60000ms timeout');
        }
        for ($h = 1; $h <= 48; $h++) {
            $start = $now->subHours($h)->startOfHour()->addMinutes(17);
            if ($start->gt($now)) {
                continue;
            }
            $rows[] = $this->runRow('archive_check', 'succeeded', $start, $start->addSeconds(4), null, null);
        }
        foreach (array_chunk($rows, 200) as $chunk) {
            BackupsDb::connection()->table('backup_runs')->insert($chunk);
        }

        return count($rows);
    }

    /** @return array<string, mixed> */
    private function runRow(string $kind, string $status, CarbonImmutable $start, CarbonImmutable $finish, ?string $label, ?int $size, ?string $error = null): array
    {
        return [
            'id' => strtolower((string) Str::ulid()),
            'run_id' => 'fake-db-1:'.($label ?? $kind.'-'.$start->format('Ymd\THis')).':'.Str::lower(Str::random(6)),
            'kind' => $kind,
            'status' => $status,
            'label' => $label,
            'size_bytes' => $size,
            'error' => $error,
            'reporter' => 'fake-db-1',
            'tool_version' => '2.54.0',
            'started_at' => $start,
            'finished_at' => $finish,
            'duration_seconds' => $finish->getTimestamp() - $start->getTimestamp(),
            'created_at' => $finish,
        ];
    }

    private function drills(string $scenario, CarbonImmutable $now): void
    {
        // [days ago, result, failing check]
        $plan = match ($scenario) {
            'degraded' => [[75, 'passed', null], [41, 'passed', null], [12, 'failed', 'row_counts_sane']],
            default => [[70, 'passed', null], [40, 'failed', 'tenant_reads_isolated'], [10, 'passed', null]],
        };
        $db = BackupsDb::connection();
        foreach ($plan as [$days, $result, $failing]) {
            $start = $now->subDays($days)->subHour();
            $restore = 1_420 + $days;
            $replay = 312;
            $verify = 95;
            $total = $restore + $replay + $verify + 410;
            $checks = [];
            foreach (array_keys(RestoreDrill::CHECKS) as $key) {
                $passed = $key !== $failing;
                $checks[] = ['key' => $key, 'passed' => $passed, 'detail' => match (true) {
                    ! $passed && $key === 'row_counts_sane' => 'orders 12% below source at target time',
                    ! $passed && $key === 'tenant_reads_isolated' => 'customers: 3 rows of another tenant visible',
                    $key === 'within_rto' => intdiv($total, 60).' min (target 60 min)',
                    $key === 'latest_row_before_target' => 'Newest order 41 s before target',
                    default => null,
                }];
            }
            $ok = count(array_filter($checks, fn ($c) => $c['passed']));
            $db->transaction(fn () => $db->table('restore_drills')->insert([
                'id' => strtolower((string) Str::ulid()),
                'run_id' => 'fake-drill-'.$start->format('Ymd').'-'.Str::lower(Str::random(6)),
                'number' => BackupReports::nextNumber($db),
                'started_at' => $start,
                'finished_at' => $start->addSeconds($total),
                'target_time' => $start->subMinutes(30),
                'result' => $result,
                'run_by' => 'Rahim Uddin',
                'host' => 'drill-vm-1',
                'restored_from_label' => $start->subDays(1)->format('Ymd').'-200001F',
                'recovered_to' => $start->subMinutes(30)->subSeconds(2),
                'restore_seconds' => $restore,
                'wal_replay_seconds' => $replay,
                'verify_seconds' => $verify,
                'total_seconds' => $total,
                'rto_seconds' => (int) config('backups.targets.rto_seconds', 3600),
                'within_rto' => true,
                'checks' => json_encode($checks),
                'checks_passed' => $ok,
                'checks_total' => count($checks),
                'notes' => $result === 'failed' ? 'Fake drill: one check failed; investigated in the runbook dry run.' : null,
                'release' => 'fake0000000000000000000000000000000000ab',
                'created_at' => $start->addSeconds($total + 5),
            ]));
        }
    }

    private function snapshots(string $scenario, CarbonImmutable $now): void
    {
        $rows = [];
        for ($i = 95; $i >= 0; $i--) {
            $at = $now->subMinutes(15 * $i)->subSeconds(20);
            $failed = $scenario === 'down' ? 375 + (int) floor((95 - $i) / 96 * 37) : 3;
            // `down`: archiving stopped 47 min ago, so no restore point is newer than that segment.
            $archivedAt = $at->subSeconds(40);
            $stopped = $scenario === 'down' && $archivedAt->gt($now->subMinutes(47));
            if ($stopped) {
                $archivedAt = $now->subMinutes(47);
            }
            $rows[] = [
                'id' => strtolower((string) Str::ulid()),
                'reported_at' => $at,
                'reporter' => 'fake-db-1',
                'earliest_recovery_at' => $now->subDays(14)->subHours(18),
                'latest_recovery_at' => $archivedAt,
                'repo_size_bytes' => 9_234_567_890,
                'full_count' => 3,
                'differential_count' => 15,
                'wal_size_bytes' => 2_147_483_648,
                'encrypted' => true,
                'archiver' => json_encode([
                    'last_archived_at' => $archivedAt->toIso8601ZuluString(),
                    'last_archived_wal' => $scenario === 'down' ? '00000001000000A2000000F2' : '00000001000000A3000000C1',
                    'failed_count' => $failed,
                    'last_failed_at' => $scenario === 'down' ? $at->subSeconds($stopped ? 30 : 90)->toIso8601ZuluString() : $now->subDays(9)->toIso8601ZuluString(),
                    'last_failed_wal' => $scenario === 'down' ? '00000001000000A2000000F3' : '00000001000000910000001E',
                    'archive_mode' => 'on',
                ]),
                'created_at' => $at,
            ];
        }
        BackupsDb::connection()->table('backup_status_reports')->insert($rows);
    }

    /** Recomputes the `backups` component in the live state and the alert rules; drops the cached overviews. */
    private function refresh(): void
    {
        try {
            $store = app(ObservabilityStore::class);
            $current = $store->hash(Keys::CURRENT);
            $state = app(InternalChecks::class)->run('backups');
            $current['backups'] = (string) json_encode($state + ['checked_at' => CarbonImmutable::now()->toIso8601ZuluString()]);
            $store->putHash(Keys::CURRENT, $current);
            app(AlertEvaluator::class)->run();
        } catch (Throwable) {
            $this->warn('The observability store is not reachable; the card updates on the next health:check.');
        }
        BackupOverview::forget();
        foreach (array_keys(HealthReporter::RANGES) as $range) {
            Cache::forget('obs:overview:'.$range);
        }
    }
}
