<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain\Models;

use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;

/**
 * PHASE-9D §4.1 / §4.5: one chain verification run (`VER-n`). Platform table: always through SecurityDb.
 *
 * @property string $id
 * @property int $number
 * @property string $scope
 * @property string|null $tenant_id
 * @property string $status
 * @property string $triggered_by_type
 * @property string|null $triggered_by_id
 * @property int|null $rows_total
 * @property int $rows_checked
 * @property int $chains_checked
 * @property int $legacy_rows_skipped
 * @property list<array<string, mixed>>|null $breaks
 * @property string|null $error_code
 */
class AuditChainVerification extends Model
{
    use HasUlids;

    public const ACTIVE = ['queued', 'running'];

    public const FINISHED = ['passed', 'failed'];

    public $timestamps = false;

    protected $table = 'audit_chain_verifications';

    protected $guarded = [];

    protected function casts(): array
    {
        return [
            'number' => 'integer', 'rows_total' => 'integer', 'rows_checked' => 'integer', 'chains_checked' => 'integer',
            'legacy_rows_skipped' => 'integer', 'breaks' => 'array', 'queued_at' => 'datetime', 'started_at' => 'datetime',
            'finished_at' => 'datetime', 'progress_at' => 'datetime',
        ];
    }
}
