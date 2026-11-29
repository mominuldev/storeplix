<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Domain\Backups\Http\Requests\BackupReportRules;
use App\Domain\Backups\Models\BackupRun;
use App\Domain\Backups\Models\BackupStatusReport;
use App\Domain\Backups\Models\RestoreDrill;
use Carbon\CarbonImmutable;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use RuntimeException;
use Throwable;

/**
 * PHASE-9B §4 (P9B-7, P9B-8): stores the backup host's reports through the default connection (the app role may
 * SELECT and INSERT the three tables). Runs and drills are idempotent by `run_id` (unique index; `INSERT … ON CONFLICT
 * (run_id) DO NOTHING`, then read): first report → created, replay → the stored row unchanged. Any other conflict (a
 * drill number already taken) is an error, never a replay. Snapshots not newer than the
 * newest stored one are ignored. Free text is redacted + truncated (S366). Log line `backup.reported` — never the body.
 */
final class BackupReports
{
    private const NUMBER_TRIES = 3;

    /**
     * @param  array<string, mixed>  $input  validated BackupRunReportInput
     * @return array{0: BackupRun, 1: bool} [row, created]
     */
    public function run(array $input): array
    {
        $started = BackupReportRules::time($input['started_at']);
        $finished = BackupReportRules::time($input['finished_at']);
        $now = CarbonImmutable::now();
        $inserted = self::insertOnce(self::db(), 'backup_runs', 'run_id', [
            'id' => strtolower((string) Str::ulid()),
            'run_id' => (string) $input['run_id'],
            'kind' => (string) $input['kind'],
            'status' => (string) $input['status'],
            'label' => $input['label'] ?? null,
            'size_bytes' => $input['size_bytes'] ?? null,
            'error' => BackupText::clean(isset($input['error']) ? (string) $input['error'] : null, 200),
            'reporter' => $input['reporter'] ?? null,
            'tool_version' => isset($input['tool_version']) ? mb_substr((string) $input['tool_version'], 0, 32) : null,
            'started_at' => $started,
            'finished_at' => $finished,
            'duration_seconds' => max(0, $finished->getTimestamp() - $started->getTimestamp()),
            'created_at' => $now,
        ]);
        $row = BackupRun::query()->where('run_id', $input['run_id'])->first() ?? throw new RuntimeException('The reported run was not stored.');
        self::log($row->kind, $row->status, $row->run_id, $inserted);

        return [$row, $inserted];
    }

    /**
     * @param  array<string, mixed>  $input  validated RestoreDrillReportInput
     * @return array{0: RestoreDrill, 1: bool} [row, created]
     */
    public function drill(array $input): array
    {
        $existing = RestoreDrill::query()->where('run_id', $input['run_id'])->first();
        if ($existing !== null) {
            self::log('restore_drill', $existing->result, $existing->run_id, false);

            return [$existing, false];
        }
        $rto = (int) config('backups.targets.rto_seconds', 3600);
        $d = (array) $input['durations'];
        $total = (int) $d['total_seconds'];
        $within = $total <= $rto;

        // checks: API sets labels and within_rto; display order of RESTORE_DRILL_CHECK_KEYS.
        $given = [];
        foreach ((array) $input['checks'] as $c) {
            $given[(string) $c['key']] = [
                'key' => (string) $c['key'],
                'passed' => filter_var($c['passed'], FILTER_VALIDATE_BOOL),
                'detail' => BackupText::clean(isset($c['detail']) ? (string) $c['detail'] : null, 200),
            ];
        }
        $given['within_rto'] = ['key' => 'within_rto', 'passed' => $within,
            'detail' => BackupHealth::ago($total).' (target '.intdiv($rto, 60).' min)'];
        $checks = [];
        foreach (array_keys(RestoreDrill::CHECKS) as $key) {
            if (isset($given[$key])) {
                $checks[] = $given[$key];
            }
        }
        $passed = count(array_filter($checks, fn (array $c) => $c['passed']));
        // P9B-15: a drill that skipped a mandatory check did not prove the restore. Stored as failed (the report is kept).
        $missing = array_values(array_diff(RestoreDrill::MANDATORY_CHECKS, array_keys($given)));
        $result = $input['result'] === 'passed' && $passed === count($checks) && $missing === [] ? 'passed' : 'failed';

        $db = self::db();
        $insert = fn (): bool => $db->transaction(function () use ($db, $input, $d, $total, $rto, $within, $checks, $passed, $result): bool {
            return self::insertOnce($db, 'restore_drills', 'run_id', [
                'id' => strtolower((string) Str::ulid()),
                'run_id' => (string) $input['run_id'],
                'number' => self::nextNumber($db),
                'started_at' => BackupReportRules::time($input['started_at']),
                'finished_at' => BackupReportRules::time($input['finished_at']),
                'target_time' => BackupReportRules::time($input['target_time']),
                'result' => $result,
                'run_by' => isset($input['run_by']) ? BackupText::clean((string) $input['run_by'], 80) : null,
                'host' => $input['host'] ?? null,
                'restored_from_label' => isset($input['restored_from_label']) ? mb_substr((string) $input['restored_from_label'], 0, 64) : null,
                'recovered_to' => BackupReportRules::time($input['recovered_to'] ?? null),
                'restore_seconds' => $d['restore_seconds'] ?? null,
                'wal_replay_seconds' => $d['wal_replay_seconds'] ?? null,
                'verify_seconds' => $d['verify_seconds'] ?? null,
                'total_seconds' => $total,
                'rto_seconds' => $rto,
                'within_rto' => $within,
                'checks' => json_encode($checks),
                'checks_passed' => $passed,
                'checks_total' => count($checks),
                'notes' => BackupText::clean(isset($input['notes']) ? (string) $input['notes'] : null, 2000),
                'release' => isset($input['release']) ? mb_substr((string) $input['release'], 0, 64) : null,
                'created_at' => CarbonImmutable::now(),
            ]);
        });
        // A taken number (a sequence behind the table) is not a replay: take the next number, then give up with an error.
        $inserted = retry(self::NUMBER_TRIES, $insert, 0, fn (Throwable $e) => $e instanceof UniqueConstraintViolationException);
        $row = RestoreDrill::query()->where('run_id', $input['run_id'])->first() ?? throw new RuntimeException('The reported drill was not stored.');
        self::log('restore_drill', $row->result, $row->run_id, $inserted);
        if ($inserted && $input['result'] === 'passed' && $missing !== []) {
            Log::warning('backup.drill_incomplete', ['run_id' => $row->run_id, 'missing' => $missing]);
        }

        return [$row, $inserted];
    }

    /** @param array<string, mixed> $input validated BackupStatusReportInput; true = stored, false = ignored (not newer) */
    public function status(array $input): bool
    {
        $reportedAt = BackupReportRules::time($input['reported_at']);
        $newest = BackupStatusReport::query()->max('reported_at');
        if ($newest !== null && ! $reportedAt->gt(CarbonImmutable::parse((string) $newest, 'UTC'))) {
            self::log('status', 'ignored', null, false);

            return false;
        }
        $repo = (array) $input['repository'];
        $archiver = null;
        if (is_array($input['archiver'] ?? null)) {
            $a = $input['archiver'];
            $iso = fn (string $k) => BackupReportRules::time($a[$k] ?? null)?->toIso8601ZuluString();
            $archiver = [
                'last_archived_at' => $iso('last_archived_at'),
                'last_archived_wal' => $a['last_archived_wal'] ?? null,
                'failed_count' => isset($a['failed_count']) ? (int) $a['failed_count'] : null,
                'last_failed_at' => $iso('last_failed_at'),
                'last_failed_wal' => $a['last_failed_wal'] ?? null,
                'archive_mode' => $a['archive_mode'] ?? null,
            ];
        }
        $inserted = self::insertOnce(self::db(), 'backup_status_reports', 'reported_at', [
            'id' => strtolower((string) Str::ulid()),
            'reported_at' => $reportedAt,
            'reporter' => $input['reporter'] ?? null,
            'earliest_recovery_at' => BackupReportRules::time($input['earliest_recovery_at'] ?? null),
            'latest_recovery_at' => BackupReportRules::time($input['latest_recovery_at'] ?? null),
            'repo_size_bytes' => (int) $repo['size_bytes'],
            'full_count' => (int) $repo['full_count'],
            'differential_count' => (int) $repo['differential_count'],
            'wal_size_bytes' => (int) $repo['wal_size_bytes'],
            'encrypted' => filter_var($repo['encrypted'], FILTER_VALIDATE_BOOL),
            'archiver' => $archiver !== null ? json_encode($archiver) : null,
            'created_at' => CarbonImmutable::now(),
        ]);
        self::log('status', $inserted ? 'stored' : 'ignored', null, $inserted);

        return $inserted;
    }

    /**
     * `INSERT … ON CONFLICT ($unique) DO NOTHING RETURNING id`: true = inserted, false = that key exists. Any other
     * violation throws (a plain "ignore" would hide it, and on sqlite also NOT NULL and CHECK violations).
     *
     * @param  array<string, mixed>  $row
     */
    private static function insertOnce(ConnectionInterface $db, string $table, string $unique, array $row): bool
    {
        return $db->table($table)->insertOrIgnoreReturning($row, ['id'], $unique)->isNotEmpty();
    }

    /** P9B-16: DRILL-n from `restore_drill_number_seq` (sqlite: max + 1 inside the transaction). */
    public static function nextNumber(ConnectionInterface $db): int
    {
        if ($db->getDriverName() === 'pgsql') {
            return (int) $db->selectOne("SELECT nextval('restore_drill_number_seq') AS n")->n;
        }

        return ((int) $db->table('restore_drills')->max('number')) + 1;
    }

    private static function db(): ConnectionInterface
    {
        return DB::connection();
    }

    private static function log(string $kind, string $status, ?string $runId, bool $created): void
    {
        Log::info('backup.reported', ['kind' => $kind, 'status' => $status, 'run_id' => $runId, 'created' => $created]);
    }
}
