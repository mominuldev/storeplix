<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Models;

use App\Domain\Identity\Models\User;
use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Support\Carbon;

/**
 * PHASE-9A §11 `incidents` [P] (no tenant_id, no RLS, no app-role grant): read and written on the platform connection
 * only (ObservabilityDb). INC-n numbers from `incident_number_seq` (sqlite: max + 1 inside the transaction).
 *
 * @property string $id
 * @property int $number
 * @property string $title
 * @property string $severity
 * @property string $status
 * @property string $source
 * @property string|null $alert_rule
 * @property string|null $alert_component
 * @property list<string> $components
 * @property string|null $owner_id
 * @property string|null $opened_by
 * @property string|null $resolved_by
 * @property Carbon $started_at
 * @property Carbon|null $identified_at
 * @property Carbon|null $monitoring_at
 * @property Carbon|null $resolved_at
 * @property Carbon|null $impact_ended_at
 * @property string|null $cause
 * @property string|null $resolution_summary
 * @property Carbon|null $alert_cleared_at
 * @property Carbon|null $last_update_at
 * @property int $revision
 * @property Carbon $created_at
 * @property Carbon $updated_at
 */
class Incident extends Model
{
    use HasUlids;

    public const SEVERITIES = ['sev1', 'sev2', 'sev3'];

    public const STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'];

    public const OPEN_STATUSES = ['investigating', 'identified', 'monitoring'];

    public const CAUSES = ['provider', 'code_or_deploy', 'infrastructure', 'unknown'];

    public const SEVERITY_LABELS = ['sev1' => 'SEV-1 Major', 'sev2' => 'SEV-2 Partial', 'sev3' => 'SEV-3 Minor'];

    public const RESOLVED = 'resolved';

    protected $table = 'incidents';

    protected $fillable = [];

    protected function casts(): array
    {
        return [
            'number' => 'integer',
            'components' => 'array',
            'started_at' => 'datetime',
            'identified_at' => 'datetime',
            'monitoring_at' => 'datetime',
            'resolved_at' => 'datetime',
            'impact_ended_at' => 'datetime',
            'alert_cleared_at' => 'datetime',
            'last_update_at' => 'datetime',
            'revision' => 'integer',
        ];
    }

    public function reference(): string
    {
        return 'INC-'.str_pad((string) $this->number, 4, '0', STR_PAD_LEFT);
    }

    public function isResolved(): bool
    {
        return $this->status === self::RESOLVED;
    }

    /** @return HasMany<IncidentUpdate, $this> */
    public function updates(): HasMany
    {
        return $this->hasMany(IncidentUpdate::class, 'incident_id');
    }

    /** @return BelongsTo<User, $this> */
    public function owner(): BelongsTo
    {
        return $this->belongsTo(User::class, 'owner_id');
    }

    /** @return BelongsTo<User, $this> */
    public function opener(): BelongsTo
    {
        return $this->belongsTo(User::class, 'opened_by');
    }
}
