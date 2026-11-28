<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Http\Requests;

use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Incidents\Models\Incident;
use Illuminate\Validation\Rule;

/** PHASE-9A §7 input limits (INCIDENT_LIMITS: title 5–120, body 10–5,000, note 1–5,000, components 1–20 distinct). */
final class IncidentRules
{
    /** @return array<string, list<mixed>> */
    public static function title(bool $required): array
    {
        return ['title' => [$required ? 'required' : 'sometimes', 'string', 'min:5', 'max:120']];
    }

    /** @return array<string, list<mixed>> */
    public static function severity(bool $required): array
    {
        return ['severity' => [$required ? 'required' : 'sometimes', 'string', Rule::in(Incident::SEVERITIES)]];
    }

    /** @return array<string, list<mixed>> */
    public static function components(bool $required): array
    {
        return [
            'components' => [$required ? 'required' : 'sometimes', 'array', 'list', 'min:1', 'max:20'],
            'components.*' => ['required', 'string', 'distinct', Rule::in(ComponentCatalog::monitoredKeys())],
        ];
    }

    /** @return array<string, list<mixed>> */
    public static function body(int $min = 10): array
    {
        return ['body' => ['required', 'string', "min:{$min}", 'max:5000']];
    }

    /** @return array<string, list<mixed>> */
    public static function revision(): array
    {
        return ['revision' => ['required', 'integer', 'min:1']];
    }
}
