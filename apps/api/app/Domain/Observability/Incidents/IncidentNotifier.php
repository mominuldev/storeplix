<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents;

use App\Domain\Identity\Models\User;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Incidents\Mail\IncidentMail;
use App\Domain\Observability\Incidents\Models\Incident;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;

/**
 * PHASE-9A P9A-31 (Q388, default in effect): opened and resolved incidents → one plain-text mail per incident per event
 * to OBSERVABILITY_ONCALL_EMAILS (comma list), else SUPPORT_TEAM_EMAIL, else nobody.
 */
final class IncidentNotifier
{
    /** @return list<string> */
    public static function recipients(): array
    {
        $list = array_values(array_filter((array) config('observability.oncall_emails', []), fn ($e) => is_string($e) && filter_var($e, FILTER_VALIDATE_EMAIL)));
        if ($list !== []) {
            return $list;
        }
        $team = config('support.team_email');

        return is_string($team) && filter_var(trim($team), FILTER_VALIDATE_EMAIL) ? [trim($team)] : [];
    }

    public function opened(Incident $incident, ?User $by, string $body): void
    {
        $this->send(IncidentMail::OPENED, $incident, $by?->name ?? 'System (alert)', $body);
    }

    public function resolved(Incident $incident, ?User $by, string $summary): void
    {
        $this->send(IncidentMail::RESOLVED, $incident, $by?->name ?? 'System', $summary);
    }

    private function send(string $event, Incident $incident, string $actor, string $body): void
    {
        $to = self::recipients();
        if ($to === []) {
            return;
        }
        Mail::to($to)->queue(new IncidentMail(
            $event,
            $incident->reference(),
            $incident->title,
            Incident::SEVERITY_LABELS[$incident->severity] ?? $incident->severity,
            $incident->status,
            array_map(fn (string $k) => ComponentCatalog::name($k), $incident->components),
            $actor,
            Str::limit($body, 1000),
            config('admin.app_url').'/integration-health/incidents/'.$incident->id,
        ));
    }
}
