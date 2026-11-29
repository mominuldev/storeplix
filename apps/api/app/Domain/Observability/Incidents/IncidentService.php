<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents;

use App\Domain\Identity\Models\User;
use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\Incidents\Models\IncidentUpdate;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Shared\Http\ApiException;
use App\Domain\Tenancy\Support\AuditLogger;
use Carbon\CarbonImmutable;
use Illuminate\Support\Str;
use Illuminate\Validation\ValidationException;

/**
 * PHASE-9A §7 (P9A-24 – P9A-28): every incident write runs on the platform connection in one transaction with the
 * incident row `FOR UPDATE`. State-changing writes carry `revision` → 409 `incident_conflict` when stale; writes on a
 * resolved incident → 409 `incident_resolved`; notes are append-only, need no revision and are allowed after resolve.
 * Every action is audited (`INCIDENT_AUDIT_ACTIONS`, platform actor or system, meta never holds bodies); opened and
 * resolved incidents mail the on-call recipients (after commit).
 */
final class IncidentService
{
    private const ORDER = ['investigating' => 0, 'identified' => 1, 'monitoring' => 2, 'resolved' => 3];

    public function __construct(private readonly AuditLogger $audit, private readonly IncidentNotifier $notifier) {}

    public static function locate(string $id): Incident
    {
        $row = preg_match('/^[0-9A-Za-z]{26}$/', $id) === 1 ? ObservabilityDb::query(Incident::class)->find(strtolower($id)) : null;

        return $row ?? throw new ApiException(404, 'not_found', 'Resource not found.');
    }

    /** @param array{title: string, severity: string, components: list<string>, status: string, body: string} $input */
    public function open(array $input, User $staff): Incident
    {
        $incident = ObservabilityDb::transaction(function () use ($input, $staff): Incident {
            $now = CarbonImmutable::now();
            $incident = ObservabilityDb::make(Incident::class);
            $incident->forceFill([
                'id' => strtolower((string) Str::ulid()),
                'number' => $this->nextNumber(),
                'title' => $input['title'],
                'severity' => $input['severity'],
                'status' => $input['status'],
                'source' => 'manual',
                'components' => array_values($input['components']),
                'owner_id' => $staff->id,
                'opened_by' => $staff->id,
                'started_at' => $now,
                'identified_at' => $input['status'] === 'identified' ? $now : null,
                'last_update_at' => $now,
                'revision' => 1,
            ])->save();
            $this->entry($incident, IncidentUpdate::STATUS_CHANGE, $input['status'], $input['body'], $staff->id, $now);

            return $incident;
        });
        $this->auditAction('incident.opened', $incident, $staff);
        $this->notifier->opened($incident, $staff, $input['body']);

        return $incident;
    }

    /**
     * P9A-24: opens one alert incident for a rule + component unless one is already open (partial unique index, race
     * safe). null = already open (or lost the race).
     */
    public function openFromAlert(string $rule, string $component, string $value, CarbonImmutable $startedAt): ?Incident
    {
        $config = AlertRules::config($rule);
        $incident = ObservabilityDb::transaction(function () use ($rule, $component, $value, $startedAt, $config): ?Incident {
            $open = ObservabilityDb::query(Incident::class)->where('source', 'alert')->where('alert_rule', $rule)
                ->where('alert_component', $component)->where('status', '<>', Incident::RESOLVED)->lockForUpdate()->first();
            if ($open !== null) {
                return null;
            }
            $now = CarbonImmutable::now();
            $id = strtolower((string) Str::ulid());
            $inserted = ObservabilityDb::connection()->table('incidents')->insertOrIgnore([
                'id' => $id,
                'number' => $this->nextNumber(),
                'title' => Str::limit(($config['name'] ?? $rule).' · '.ComponentCatalog::name($component), 120, ''),
                'severity' => (string) ($config['severity'] ?? 'sev2'),
                'status' => 'investigating',
                'source' => 'alert',
                'alert_rule' => $rule,
                'alert_component' => $component,
                'components' => json_encode([$component]),
                'started_at' => $startedAt->min($now),
                'last_update_at' => $now,
                'revision' => 1,
                'created_at' => $now,
                'updated_at' => $now,
            ]);
            if ($inserted === 0) {
                return null;
            }
            /** @var Incident $incident */
            $incident = ObservabilityDb::query(Incident::class)->findOrFail($id);
            $this->entry($incident, IncidentUpdate::STATUS_CHANGE, 'investigating', Str::limit($value, 5000, ''), null, $now);

            return $incident;
        });
        if ($incident !== null) {
            $this->auditAction('incident.opened', $incident, null);
            $this->notifier->opened($incident, null, $value);
        }

        return $incident;
    }

    /** P9A-24 system timeline entry on an open alert incident ("Alert cleared at …" / "Alert firing again"). */
    public function systemUpdate(Incident $incident, string $body, bool $cleared, ?CarbonImmutable $at = null): void
    {
        ObservabilityDb::transaction(function () use ($incident, $body, $cleared, $at): void {
            $row = $this->lock($incident->id);
            if ($row->isResolved()) {
                return;
            }
            $now = $at ?? CarbonImmutable::now();
            $this->entry($row, IncidentUpdate::UPDATE, $row->status, $body, null, $now);
            $row->forceFill([
                'alert_cleared_at' => $cleared ? $now : null,
                'last_update_at' => $now,
                'revision' => $row->revision + 1,
            ])->save();
        });
    }

    /** @param array{revision: int, title?: string, severity?: string, components?: list<string>, owner_id?: string|null} $input */
    public function updateDetails(Incident $incident, array $input, User $staff): Incident
    {
        $changed = [];
        $row = ObservabilityDb::transaction(function () use ($incident, $input, &$changed): Incident {
            $row = $this->guard($incident->id, (int) $input['revision']);
            if (array_key_exists('owner_id', $input) && $input['owner_id'] !== null && ! IncidentOwners::isValid((string) $input['owner_id'])) {
                throw new ApiException(422, 'incident_owner_invalid', 'The owner must be active staff who can manage incidents.');
            }
            foreach (['title', 'severity', 'components', 'owner_id'] as $field) {
                if (! array_key_exists($field, $input)) {
                    continue;
                }
                $value = $field === 'components' ? array_values((array) $input[$field]) : ($field === 'owner_id' && $input[$field] !== null ? strtolower((string) $input[$field]) : $input[$field]);
                if ($row->{$field} !== $value) {
                    $row->{$field} = $value;
                    $changed[] = $field === 'owner_id' ? 'owner' : $field;
                }
            }
            if ($changed !== []) {
                $row->revision++;
                $row->save();
            }

            return $row;
        });
        if ($changed !== []) {
            $this->auditAction('incident.details_updated', $row, $staff, ['changed' => $changed]);
        }

        return $row;
    }

    public function postUpdate(Incident $incident, int $revision, ?string $status, string $body, User $staff): Incident
    {
        $row = ObservabilityDb::transaction(function () use ($incident, $revision, $status, $body, $staff): Incident {
            $row = $this->guard($incident->id, $revision);
            $now = CarbonImmutable::now();
            $change = $status !== null && $status !== $row->status;
            if ($change) {
                $row->status = $status;
                if ($status === 'identified') {
                    $row->identified_at = $now;
                } elseif ($status === 'monitoring') {
                    $row->monitoring_at = $now;
                }
                // Moving back clears the later status timestamps (P9A-26).
                if (self::ORDER[$status] < self::ORDER['identified']) {
                    $row->identified_at = null;
                }
                if (self::ORDER[$status] < self::ORDER['monitoring']) {
                    $row->monitoring_at = null;
                }
            }
            $this->entry($row, $change ? IncidentUpdate::STATUS_CHANGE : IncidentUpdate::UPDATE, $row->status, $body, $staff->id, $now);
            $row->last_update_at = $now;
            $row->revision++;
            $row->save();

            return $row;
        });
        $this->auditAction('incident.update_posted', $row, $staff);

        return $row;
    }

    public function addNote(Incident $incident, string $body, User $staff): Incident
    {
        $row = ObservabilityDb::transaction(function () use ($incident, $body, $staff): Incident {
            $row = $this->lock($incident->id);
            $this->entry($row, IncidentUpdate::NOTE, $row->status, $body, $staff->id, CarbonImmutable::now());

            return $row;
        });
        $this->auditAction('incident.note_added', $row, $staff);

        return $row;
    }

    /**
     * PHASE-9B §8.4: a System note (no author) from a console tool — e.g. `backups:record-tenant-recovery`. Allowed on a
     * resolved incident like any note; the caller writes its own audit row.
     */
    public function systemNote(Incident $incident, string $body): Incident
    {
        return ObservabilityDb::transaction(function () use ($incident, $body): Incident {
            $row = $this->lock($incident->id);
            $this->entry($row, IncidentUpdate::NOTE, $row->status, Str::limit($body, 5000, ''), null, CarbonImmutable::now());

            return $row;
        });
    }

    public function resolve(Incident $incident, int $revision, CarbonImmutable $impactEndedAt, string $cause, string $summary, User $staff): Incident
    {
        $row = ObservabilityDb::transaction(function () use ($incident, $revision, $impactEndedAt, $cause, $summary, $staff): Incident {
            $row = $this->guard($incident->id, $revision);
            $now = CarbonImmutable::now();
            // The dialog picks minutes, so a value inside started_at's minute is accepted and clamped to started_at (P9A-QA-2).
            $started = CarbonImmutable::instance($row->started_at);
            if ($impactEndedAt->lt($started->startOfMinute()) || $impactEndedAt->gt($now)) {
                throw ValidationException::withMessages(['impact_ended_at' => ['Impact must end between the incident start and now.']]);
            }
            if ($impactEndedAt->lt($started)) {
                $impactEndedAt = $started;
            }
            $row->forceFill([
                'status' => Incident::RESOLVED,
                'resolved_at' => $now,
                'resolved_by' => $staff->id,
                'impact_ended_at' => $impactEndedAt,
                'cause' => $cause,
                'resolution_summary' => $summary,
                'last_update_at' => $now,
                'revision' => $row->revision + 1,
            ])->save();
            $this->entry($row, IncidentUpdate::STATUS_CHANGE, Incident::RESOLVED, $summary, $staff->id, $now);

            return $row;
        });
        $this->auditAction('incident.resolved', $row, $staff, ['cause' => $cause]);
        $this->notifier->resolved($row, $staff, $summary);

        return $row;
    }

    /** Locks the row, then: resolved → 409 incident_resolved; stale revision → 409 incident_conflict. */
    private function guard(string $id, int $revision): Incident
    {
        $row = $this->lock($id);
        if ($row->isResolved()) {
            throw new ApiException(409, 'incident_resolved', 'This incident is resolved and can no longer change.');
        }
        if ($row->revision !== $revision) {
            throw new ApiException(409, 'incident_conflict', 'Someone else changed this incident. Reload to see the latest version.');
        }

        return $row;
    }

    private function lock(string $id): Incident
    {
        /** @var Incident|null $row */
        $row = ObservabilityDb::query(Incident::class)->lockForUpdate()->find($id);

        return $row ?? throw new ApiException(404, 'not_found', 'Resource not found.');
    }

    private function entry(Incident $incident, string $kind, string $status, string $body, ?string $authorId, CarbonImmutable $at): void
    {
        $update = ObservabilityDb::make(IncidentUpdate::class);
        $update->forceFill([
            'id' => strtolower((string) Str::ulid()),
            'incident_id' => $incident->id,
            'kind' => $kind,
            'status' => $status,
            'body' => $body,
            'author_id' => $authorId,
            'created_at' => $at,
        ])->save();
    }

    private function nextNumber(): int
    {
        $db = ObservabilityDb::connection();
        if ($db->getDriverName() === 'pgsql') {
            return (int) $db->selectOne("SELECT nextval('incident_number_seq') AS n")->n;
        }

        return ((int) $db->table('incidents')->max('number')) + 1;
    }

    /** P9A-28: platform actor (or system), tenantId false; meta = number, severity, status, components (+ changed) — never bodies. */
    private function auditAction(string $action, Incident $incident, ?User $staff, array $extra = []): void
    {
        $meta = ['number' => $incident->number, 'severity' => $incident->severity, 'status' => $incident->status,
            'components' => $incident->components] + $extra;
        $staff === null
            ? $this->audit->log($action, $incident, $meta, tenantId: false, system: true)
            : $this->audit->log($action, $incident, $meta, $staff, tenantId: false, platform: true);
    }
}
