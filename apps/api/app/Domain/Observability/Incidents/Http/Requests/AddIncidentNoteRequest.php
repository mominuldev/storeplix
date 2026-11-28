<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Http\Requests;

use Illuminate\Foundation\Http\FormRequest;

/** PHASE-9A §7.6 `AddIncidentNoteInput` (1–5,000 characters, no revision). */
final class AddIncidentNoteRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /** @return array<string, list<mixed>> */
    public function rules(): array
    {
        return IncidentRules::body(1);
    }
}
