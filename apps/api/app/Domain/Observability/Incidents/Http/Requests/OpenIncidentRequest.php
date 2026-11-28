<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Http\Requests;

use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;

/** PHASE-9A §7.3 `OpenIncidentInput`. */
final class OpenIncidentRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true; // `platform.can:manage_incidents` on the route
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        return IncidentRules::title(true) + IncidentRules::severity(true) + IncidentRules::components(true)
            + ['status' => ['required', 'string', Rule::in(['investigating', 'identified'])]] + IncidentRules::body();
    }
}
