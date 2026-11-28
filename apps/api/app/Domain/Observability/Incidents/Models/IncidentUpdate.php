<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Models;

use App\Domain\Identity\Models\User;
use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Support\Carbon;

/**
 * PHASE-9A §11 `incident_updates` [P]: immutable timeline entries (status_change | update | note). author null = System.
 * Bodies are plain text (escaped on render, never Markdown) and never copied into audit rows or logs.
 *
 * @property string $id
 * @property string $incident_id
 * @property string $kind
 * @property string $status
 * @property string $body
 * @property string|null $author_id
 * @property Carbon $created_at
 */
class IncidentUpdate extends Model
{
    use HasUlids;

    public const STATUS_CHANGE = 'status_change';

    public const UPDATE = 'update';

    public const NOTE = 'note';

    public const UPDATED_AT = null;

    protected $table = 'incident_updates';

    protected $fillable = [];

    protected function casts(): array
    {
        return ['created_at' => 'datetime'];
    }

    /** @return BelongsTo<User, $this> */
    public function author(): BelongsTo
    {
        return $this->belongsTo(User::class, 'author_id');
    }
}
