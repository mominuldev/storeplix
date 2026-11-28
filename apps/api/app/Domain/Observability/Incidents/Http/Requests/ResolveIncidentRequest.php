<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Http\Requests;

use App\Domain\Observability\Incidents\Models\Incident;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;

/** PHASE-9A §7.7 `ResolveIncidentInput` (impact_ended_at ∈ [started_at, now] is checked by the service). */
final class ResolveIncidentRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        return IncidentRules::revision() + [
            'impact_ended_at' => ['required', 'date'],
            'cause' => ['required', 'string', Rule::in(Incident::CAUSES)],
            'summary' => ['required', 'string', 'min:10', 'max:5000'],
        ];
    }
}
