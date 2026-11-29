<?php

declare(strict_types=1);

namespace App\Domain\Backups\Models;

use Carbon\CarbonImmutable;
use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;

/**
 * PHASE-9B §12.3 `restore_drills` [P]: one timed restore drill (immutable; idempotent by `run_id`; DRILL-n).
 *
 * @property string $id
 * @property string $run_id
 * @property int $number
 * @property CarbonImmutable $started_at
 * @property CarbonImmutable $finished_at
 * @property CarbonImmutable $target_time
 * @property string $result
 * @property string|null $run_by
 * @property string|null $host
 * @property string|null $restored_from_label
 * @property CarbonImmutable|null $recovered_to
 * @property int|null $restore_seconds
 * @property int|null $wal_replay_seconds
 * @property int|null $verify_seconds
 * @property int $total_seconds
 * @property int $rto_seconds
 * @property bool $within_rto
 * @property list<array{key: string, passed: bool, detail: string|null}> $checks
 * @property int $checks_passed
 * @property int $checks_total
 * @property string|null $notes
 * @property string|null $release
 * @property CarbonImmutable $created_at
 */
class RestoreDrill extends Model
{
    use HasUlids;

    public const RESULTS = ['passed', 'failed'];

    /** RESTORE_DRILL_CHECK_KEYS / RESTORE_DRILL_CHECK_LABELS (@storeplix/types), display order. */
    public const CHECKS = [
        'migrations_current' => 'Migrations current',
        'rls_enabled' => 'RLS enabled on all RLS tables',
        'roles_present' => 'DB roles present',
        'row_counts_sane' => 'Row counts sane',
        'latest_row_before_target' => 'Latest order ≤ target time',
        'tenant_reads_isolated' => 'Tenant reads go through RLS',
        'foreign_keys_valid' => 'FKs valid',
        'sequences_ahead' => 'Sequences ahead of max ids',
        'extensions_present' => 'Extensions present',
        'media_references_resolve' => 'Media references resolve',
        'api_boots' => 'API boots',
        'within_rto' => 'Finished under 1 h',
    ];

    /**
     * Checks a passed drill must contain: all but `media_references_resolve` (omitted without storage credentials,
     * §8.2) and `within_rto` (the API adds it).
     */
    public const MANDATORY_CHECKS = ['migrations_current', 'rls_enabled', 'roles_present', 'row_counts_sane',
        'latest_row_before_target', 'tenant_reads_isolated', 'foreign_keys_valid', 'sequences_ahead', 'extensions_present', 'api_boots'];

    public const REPORT_SOURCE = 'infrastructure/backup/restore-drill.sh';

    public $timestamps = false;

    protected $table = 'restore_drills';

    protected $fillable = [];

    protected function casts(): array
    {
        return [
            'number' => 'integer',
            'started_at' => 'immutable_datetime',
            'finished_at' => 'immutable_datetime',
            'target_time' => 'immutable_datetime',
            'recovered_to' => 'immutable_datetime',
            'restore_seconds' => 'integer',
            'wal_replay_seconds' => 'integer',
            'verify_seconds' => 'integer',
            'total_seconds' => 'integer',
            'rto_seconds' => 'integer',
            'within_rto' => 'boolean',
            'checks' => 'array',
            'checks_passed' => 'integer',
            'checks_total' => 'integer',
            'created_at' => 'immutable_datetime',
        ];
    }

    public static function reference(int $number): string
    {
        return 'DRILL-'.str_pad((string) $number, 4, '0', STR_PAD_LEFT);
    }
}
