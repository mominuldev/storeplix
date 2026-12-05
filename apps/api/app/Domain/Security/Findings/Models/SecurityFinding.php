<?php

declare(strict_types=1);

namespace App\Domain\Security\Findings\Models;

use Illuminate\Database\Eloquent\Concerns\HasUlids;
use Illuminate\Database\Eloquent\Model;

/**
 * PHASE-9D §4.1 / P9D-12, P9D-25: one pentest finding (`PT-n`). Platform table; always through SecurityDb. Imported by
 * console, then only status / owner / due date / retest / linked fix / acceptance change (FindingService).
 *
 * @property string $id
 * @property string $ref
 * @property int $ref_number
 * @property string $pentest_label
 * @property string $title
 * @property string $area
 * @property string $severity
 * @property string|null $cvss
 * @property string $report_ref
 * @property string $description
 * @property string|null $owner_id
 * @property string $status
 * @property string $retest_status
 * @property string|null $retest_by
 * @property string|null $linked_fix
 * @property string|null $accepted_reason
 * @property int $version
 */
class SecurityFinding extends Model
{
    use HasUlids;

    public const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

    public const STATUSES = ['open', 'fixing', 'fixed', 'accepted_risk'];

    public const OPEN = ['open', 'fixing'];

    public const RETEST = ['pending', 'passed', 'failed', 'not_needed'];

    /** P9D-14 fix deadline in days from found_on (FINDING_SLA_DAYS); null = none. */
    public const SLA_DAYS = ['critical' => 3, 'high' => 7, 'medium' => 30, 'low' => 90, 'info' => null];

    protected $table = 'security_findings';

    protected $guarded = [];

    protected function casts(): array
    {
        return [
            'ref_number' => 'integer', 'version' => 'integer', 'found_on' => 'date', 'due_on' => 'date', 'retest_on' => 'date',
            'accepted_until' => 'date',
        ];
    }
}
