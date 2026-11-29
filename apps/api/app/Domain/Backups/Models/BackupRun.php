<?php

declare(strict_types=1);

namespace App\Domain\Backups\Models;

use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Support\Carbon;

/**
 * PHASE-9B §12.3 `backup_runs` [P]: one reported pgBackRest run (immutable; idempotent by `run_id`).
 *
 * @property string $id
 * @property string $run_id
 * @property string $kind
 * @property string $status
 * @property string|null $label
 * @property int|null $size_bytes
 * @property string|null $error
 * @property string|null $reporter
 * @property string|null $tool_version
 * @property Carbon $started_at
 * @property Carbon $finished_at
 * @property int $duration_seconds
 * @property Carbon $created_at
 */
class BackupRun extends Model
{
    use HasUlids;

    public const KINDS = ['full', 'differential', 'expire', 'archive_check'];

    public const BASE_KINDS = ['full', 'differential'];

    public const STATUSES = ['succeeded', 'failed'];

    public $timestamps = false;

    protected $table = 'backup_runs';

    protected $fillable = [];

    protected function casts(): array
    {
        return [
            'size_bytes' => 'integer',
            'duration_seconds' => 'integer',
            'started_at' => 'immutable_datetime',
            'finished_at' => 'immutable_datetime',
            'created_at' => 'immutable_datetime',
        ];
    }
}
