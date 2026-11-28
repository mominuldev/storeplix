<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents;

use App\Domain\Admin\Authorization\PlatformPermission;
use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\Incidents\Models\IncidentUpdate;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Shared\Http\UserRef;
use Carbon\CarbonImmutable;
use Illuminate\Support\Collection;
use Illuminate\Support\Str;

/** openapi 1.28.0 `IncidentSummary` / `Incident` (@storeplix/types). Bodies are returned as plain text. */
final class IncidentPresenter
{
    /** @param array<string, string> $statuses component → current status */
    public function __construct(private readonly array $statuses = []) {}

    /**
     * @param  iterable<Incident>  $incidents
     * @return list<array<string, mixed>>
     */
    public function summaries(iterable $incidents): array
    {
        $incidents = collect($incidents);
        $users = $this->users($incidents->pluck('owner_id')->filter()->all());
        $last = $this->lastUpdates($incidents->pluck('id')->all());

        return $incidents->map(fn (Incident $i) => $this->summary($i, $users, $last[$i->id] ?? null))->values()->all();
    }

    /**
     * @param  Collection<string, User>  $users
     * @return array<string, mixed>
     */
    public function summary(Incident $i, Collection $users, ?string $lastUpdate): array
    {
        $end = $i->impact_ended_at ?? $i->resolved_at ?? CarbonImmutable::now();

        return [
            'id' => $i->id,
            'number' => $i->number,
            'reference' => $i->reference(),
            'title' => $i->title,
            'severity' => $i->severity,
            'status' => $i->status,
            'source' => $i->source,
            'alert_rule' => $i->source === 'alert' && $i->alert_rule !== null ? [
                'key' => $i->alert_rule,
                'name' => (string) (AlertRules::config($i->alert_rule)['name'] ?? $i->alert_rule),
                'component' => (string) $i->alert_component,
            ] : null,
            'components' => array_map(fn (string $k) => ['key' => $k, 'name' => ComponentCatalog::name($k), 'status' => $this->statuses[$k] ?? 'unknown'], $i->components),
            'owner' => UserRef::of($i->owner_id !== null ? $users->get($i->owner_id) : null),
            'started_at' => UserRef::iso($i->started_at),
            'resolved_at' => UserRef::iso($i->resolved_at),
            'duration_seconds' => max(0, $end->getTimestamp() - $i->started_at->getTimestamp()),
            'last_update' => $lastUpdate !== null ? Str::limit($lastUpdate, 157) : null,
            'last_update_at' => UserRef::iso($i->last_update_at),
        ];
    }

    /** @return array<string, mixed> */
    public function detail(Incident $i, User $viewer): array
    {
        /** @var Collection<int, IncidentUpdate> $updates */
        $updates = ObservabilityDb::query(IncidentUpdate::class)->where('incident_id', $i->id)->orderBy('created_at')->orderBy('id')->get();
        $users = $this->users([...array_filter([$i->owner_id, $i->opened_by]), ...$updates->pluck('author_id')->filter()->all()]);
        $last = $updates->filter(fn (IncidentUpdate $u) => $u->kind !== IncidentUpdate::NOTE)->last();
        $role = PlatformRole::tryFrom((string) $viewer->platform_role);
        $manage = $role !== null && $role->can(PlatformPermission::ManageIncidents);
        $open = ! $i->isResolved();

        return $this->summary($i, $users, $last?->body) + [
            'opened_by' => UserRef::of($i->opened_by !== null ? $users->get($i->opened_by) : null),
            'identified_at' => UserRef::iso($i->identified_at),
            'monitoring_at' => UserRef::iso($i->monitoring_at),
            'impact_ended_at' => UserRef::iso($i->impact_ended_at),
            'cause' => $i->cause,
            'resolution_summary' => $i->resolution_summary,
            'alert_cleared_at' => UserRef::iso($i->alert_cleared_at),
            'time_to_identify_seconds' => $i->identified_at !== null ? max(0, $i->identified_at->getTimestamp() - $i->started_at->getTimestamp()) : null,
            'steps' => $this->steps($i, $updates, $users),
            'updates' => $updates->map(fn (IncidentUpdate $u) => [
                'id' => $u->id,
                'kind' => $u->kind,
                'status' => $u->status,
                'body' => $u->body,
                'author' => ($author = $u->author_id !== null ? $users->get($u->author_id) : null) !== null
                    ? UserRef::of($author) + ['platform_role' => $author->platform_role] : null,
                'created_at' => UserRef::iso($u->created_at),
            ])->values()->all(),
            'revision' => $i->revision,
            'can' => ['update' => $manage && $open, 'resolve' => $manage && $open, 'note' => $manage, 'edit' => $manage && $open],
        ];
    }

    /**
     * Stepper (Figma 2151:11595): reached_at from the status timestamps (investigating: the newest status change to it
     * that is still in effect); `by` = author of that status change (null with reached_at = System).
     *
     * @param  Collection<int, IncidentUpdate>  $updates
     * @param  Collection<string, User>  $users
     * @return list<array{status: string, reached_at: string|null, by: array{id: string, name: string}|null}>
     */
    private function steps(Incident $i, Collection $updates, Collection $users): array
    {
        $changes = $updates->filter(fn (IncidentUpdate $u) => $u->kind === IncidentUpdate::STATUS_CHANGE);
        $reached = [
            'investigating' => $changes->filter(fn (IncidentUpdate $u) => $u->status === 'investigating')->last()?->created_at,
            'identified' => $i->identified_at,
            'monitoring' => $i->monitoring_at,
            'resolved' => $i->resolved_at,
        ];
        $steps = [];
        foreach (Incident::STATUSES as $status) {
            $at = $reached[$status];
            $by = null;
            if ($at !== null) {
                $change = $changes->filter(fn (IncidentUpdate $u) => $u->status === $status)->last();
                $by = $change?->author_id !== null ? UserRef::of($users->get($change->author_id)) : null;
            }
            $steps[] = ['status' => $status, 'reached_at' => UserRef::iso($at), 'by' => $by];
        }

        return $steps;
    }

    /**
     * @param  list<string>  $ids
     * @return Collection<string, User>
     */
    private function users(array $ids): Collection
    {
        $ids = array_values(array_unique(array_filter($ids)));

        return $ids === [] ? collect() : User::query()->whereKey($ids)->get()->keyBy('id');
    }

    /**
     * Body of the newest update or status change (not notes) per incident.
     *
     * @param  list<string>  $ids
     * @return array<string, string>
     */
    private function lastUpdates(array $ids): array
    {
        if ($ids === []) {
            return [];
        }
        $rows = ObservabilityDb::query(IncidentUpdate::class)->whereIn('incident_id', $ids)->where('kind', '<>', IncidentUpdate::NOTE)
            ->orderBy('created_at')->orderBy('id')->get(['incident_id', 'body']);
        $out = [];
        foreach ($rows as $row) {
            $out[$row->incident_id] = $row->body;
        }

        return $out;
    }
}
