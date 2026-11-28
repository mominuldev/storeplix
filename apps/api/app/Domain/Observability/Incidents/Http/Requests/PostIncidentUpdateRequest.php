<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Http\Requests;

use App\Domain\Observability\Incidents\Models\Incident;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Rule;

/** PHASE-9A §7.5 `PostIncidentUpdateInput` (`status: null` = keep the current status). */
final class PostIncidentUpdateRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        return IncidentRules::revision() + ['status' => ['present', 'nullable', 'string', Rule::in(Incident::OPEN_STATUSES)]] + IncidentRules::body();
    }
}
