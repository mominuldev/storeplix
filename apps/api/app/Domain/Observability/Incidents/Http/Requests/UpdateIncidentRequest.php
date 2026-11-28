<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Http\Requests;

use Illuminate\Foundation\Http\FormRequest;

/** PHASE-9A §7.4 `UpdateIncidentInput` (omitted fields stay; owner_id null = no owner). */
final class UpdateIncidentRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        return IncidentRules::revision() + IncidentRules::title(false) + IncidentRules::severity(false) + IncidentRules::components(false)
            + ['owner_id' => ['sometimes', 'nullable', 'string', 'regex:/^[0-9A-Za-z]{26}$/']];
    }
}
