<?php

declare(strict_types=1);

namespace App\Domain\Security\Findings;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Security\Findings\Models\SecurityFinding;
use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;

/** PHASE-9D §5.1: SecurityFindingSummary / SecurityFinding (openapi 1.30.0). */
final class FindingPresenter
{
    /**
     * @param  list<SecurityFinding>  $findings
     * @return list<array<string, mixed>>
     */
    public static function summaries(array $findings): array
    {
        $names = self::names(array_map(fn (SecurityFinding $f) => $f->owner_id, $findings));

        return array_map(fn (SecurityFinding $f) => self::summary($f, $names), $findings);
    }

    /**
     * @param  array<string, string>  $names
     * @return array<string, mixed>
     */
    public static function summary(SecurityFinding $f, array $names): array
    {
        $due = $f->getAttribute('due_on');
        $today = CarbonImmutable::now()->toDateString();

        return [
            'id' => $f->id,
            'ref' => $f->ref,
            'title' => $f->title,
            'area' => $f->area,
            'severity' => $f->severity,
            'owner' => $f->owner_id !== null && isset($names[$f->owner_id]) ? ['id' => $f->owner_id, 'name' => $names[$f->owner_id]] : null,
            'due_on' => self::date($due),
            'overdue' => $due !== null && self::date($due) < $today && in_array($f->status, SecurityFinding::OPEN, true),
            'status' => $f->status,
            'retest' => ['status' => $f->retest_status, 'at' => self::date($f->getAttribute('retest_on')), 'by' => $f->retest_by],
        ];
    }

    /** @return array<string, mixed> */
    public static function detail(SecurityFinding $f): array
    {
        $events = SecurityDb::connection()->table('security_finding_events')->where('finding_id', $f->id)
            ->orderBy('created_at')->orderBy('id')->get();
        $names = self::names([$f->owner_id, ...$events->pluck('actor_id')->all()]);

        return self::summary($f, $names) + [
            'pentest_label' => $f->pentest_label,
            'cvss' => $f->cvss !== null ? (float) $f->cvss : null,
            'found_on' => self::date($f->getAttribute('found_on')),
            'report_ref' => $f->report_ref,
            'description' => $f->description,
            'linked_fix' => $f->linked_fix,
            'accepted_until' => self::date($f->getAttribute('accepted_until')),
            'accepted_reason' => $f->accepted_reason,
            'version' => $f->version,
            'history' => $events->map(fn ($e) => [
                'kind' => (string) $e->kind,
                'from' => $e->from,
                'to' => $e->to,
                'note' => $e->note,
                'actor' => $e->actor_id !== null && isset($names[$e->actor_id]) ? ['id' => (string) $e->actor_id, 'name' => $names[$e->actor_id]] : null,
                'at' => AdminPresenter::ts($e->created_at),
            ])->values()->all(),
        ];
    }

    public static function date(mixed $value): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }

        return $value instanceof \DateTimeInterface ? $value->format('Y-m-d') : substr((string) $value, 0, 10);
    }

    /**
     * @param  list<string|null>  $ids
     * @return array<string, string>
     */
    private static function names(array $ids): array
    {
        $ids = array_values(array_unique(array_filter($ids, fn ($id) => is_string($id) && $id !== '')));

        return $ids === [] ? [] : SecurityDb::connection()->table('users')->whereIn('id', $ids)->pluck('name', 'id')->map(fn ($n) => (string) $n)->all();
    }
}
