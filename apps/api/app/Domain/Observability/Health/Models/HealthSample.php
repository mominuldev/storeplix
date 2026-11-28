<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health\Models;

use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Support\Carbon;

/**
 * PHASE-9A §11 `health_samples` [P]: one row per component per finished 5-minute bucket (P9A-20), kept 30 days.
 *
 * @property string $id
 * @property string $component
 * @property Carbon $bucket_start
 * @property string $status
 * @property int $observations
 * @property int $up_observations
 * @property int|null $calls
 * @property int|null $errors
 * @property int|null $p95_ms
 * @property array<string, mixed> $metrics
 */
class HealthSample extends Model
{
    use HasUlids;

    public const UPDATED_AT = null;

    protected $table = 'health_samples';

    protected $fillable = [];

    protected function casts(): array
    {
        return ['bucket_start' => 'datetime', 'metrics' => 'array', 'observations' => 'integer', 'up_observations' => 'integer',
            'calls' => 'integer', 'errors' => 'integer', 'p95_ms' => 'integer'];
    }
}
