<?php

declare(strict_types=1);

namespace App\Domain\Admin\Security\Http\Requests;

use App\Domain\Observability\Incidents\IncidentOwners;
use App\Domain\Security\Findings\Models\SecurityFinding;
use Closure;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;

/**
 * PHASE-9D P9D-25 `PATCH /admin/security/findings/{finding}` (SecurityFindingUpdateInput). `platform.can:manage_incidents`
 * on the route; the note length and status rules are `finding_rule` errors (FindingService). Severity, title and
 * description are read-only (prohibited).
 */
class UpdateFindingRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, mixed> */
    public function rules(): array
    {
        return [
            'version' => ['required', 'integer', 'min:1'],
            'note' => ['present', 'nullable', 'string', 'max:2000'],
            'status' => ['sometimes', 'string', Rule::in(SecurityFinding::STATUSES)],
            'owner_id' => ['sometimes', 'nullable', 'string', 'regex:/^[0-9A-Za-z]{26}$/', function (string $attribute, mixed $value, Closure $fail): void {
                if (is_string($value) && ! IncidentOwners::isValid($value)) {
                    $fail('The owner must be active staff who can manage incidents.');
                }
            }],
            'due_on' => ['sometimes', 'nullable', 'date_format:Y-m-d'],
            'retest' => ['sometimes', 'array:status,at,by'],
            'retest.status' => ['required_with:retest', 'string', Rule::in(SecurityFinding::RETEST)],
            'retest.at' => ['sometimes', 'nullable', 'date_format:Y-m-d'],
            'retest.by' => ['sometimes', 'nullable', 'string', 'max:120'],
            'linked_fix' => ['sometimes', 'nullable', 'string', 'max:200'],
            'accepted_until' => ['sometimes', 'nullable', 'date_format:Y-m-d'],
            'accepted_reason' => ['sometimes', 'nullable', 'string', 'max:2000'],
            'severity' => ['prohibited'],
            'title' => ['prohibited'],
            'description' => ['prohibited'],
            'cvss' => ['prohibited'],
        ];
    }
}
