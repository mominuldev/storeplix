<?php

declare(strict_types=1);

namespace App\Domain\Backups\Models;

use Carbon\CarbonImmutable;
use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;

/**
 * PHASE-9B §12.3 `backup_status_reports` [P]: the backup host's 15-minute snapshot (kept 7 days).
 *
 * @property string $id
 * @property CarbonImmutable $reported_at
 * @property string|null $reporter
 * @property CarbonImmutable|null $earliest_recovery_at
 * @property CarbonImmutable|null $latest_recovery_at
 * @property int $repo_size_bytes
 * @property int $full_count
 * @property int $differential_count
 * @property int $wal_size_bytes
 * @property bool $encrypted
 * @property array{last_archived_at?: string|null, last_archived_wal?: string|null, failed_count?: int|null, last_failed_at?: string|null, last_failed_wal?: string|null, archive_mode?: string|null}|null $archiver
 * @property CarbonImmutable $created_at
 */
class BackupStatusReport extends Model
{
    use HasUlids;

    public $timestamps = false;

    protected $table = 'backup_status_reports';

    protected $fillable = [];

    protected function casts(): array
    {
        return [
            'reported_at' => 'immutable_datetime',
            'earliest_recovery_at' => 'immutable_datetime',
            'latest_recovery_at' => 'immutable_datetime',
            'repo_size_bytes' => 'integer',
            'full_count' => 'integer',
            'differential_count' => 'integer',
            'wal_size_bytes' => 'integer',
            'encrypted' => 'boolean',
            'archiver' => 'array',
            'created_at' => 'immutable_datetime',
        ];
    }
}
