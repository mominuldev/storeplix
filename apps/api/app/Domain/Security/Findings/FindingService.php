<?php

declare(strict_types=1);

namespace App\Domain\Security\Findings;

use App\Domain\Admin\Authorization\PlatformPermission;
use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Security\Findings\Models\SecurityFinding;
use App\Domain\Security\SecurityDb;
use App\Domain\Shared\Http\ApiException;
use App\Domain\Tenancy\Support\AuditDiff;
use App\Domain\Tenancy\Support\AuditLogger;
use Carbon\CarbonImmutable;
use Illuminate\Support\Str;

/**
 * PHASE-9D P9D-25 (S404): the drawer save. Row lock + optimistic `version` (409 `finding_conflict`). Rules (422
 * `finding_rule`, details.rule): a note of ≥ 10 chars always (`note_required`); `accepted_risk` needs `manage_settings`
 * (`acceptance_forbidden`), a reason (`acceptance_reason`) and accepted_until after today and ≤ 90 days ahead
 * (`acceptance_expiry`); `fixed` needs a passed retest with date and who (`retest_required`). Leaving accepted_risk
 * clears the acceptance. Severity, title and description never change here. Each save: version + 1, one history event
 * per changed kind plus a `note` event, and an audit row `security_finding.updated` with an allowlisted diff.
 */
final class FindingService
{
    public const NOTE_MIN = 10;

    public const ACCEPT_MAX_DAYS = 90;

    public static function locate(string $id): SecurityFinding
    {
        $row = SecurityDb::query(SecurityFinding::class)->whereKey(strtolower($id))->first();

        return $row ?? throw new ApiException(404, 'not_found', 'Resource not found.');
    }

    /** @param array<string, mixed> $input validated UpdateFindingRequest data */
    public function update(string $id, array $input, User $staff): SecurityFinding
    {
        $note = trim((string) ($input['note'] ?? ''));
        if (mb_strlen($note) < self::NOTE_MIN) {
            throw self::rule('note_required', 'Add a note of at least '.self::NOTE_MIN.' characters.');
        }

        return SecurityDb::transaction(function () use ($id, $input, $note, $staff): SecurityFinding {
            /** @var SecurityFinding|null $finding */
            $finding = SecurityDb::query(SecurityFinding::class)->whereKey(strtolower($id))->lockForUpdate()->first();
            if ($finding === null) {
                throw new ApiException(404, 'not_found', 'Resource not found.');
            }
            if ((int) $input['version'] !== $finding->version) {
                throw new ApiException(409, 'finding_conflict', 'Someone else changed this finding. Reload to see the latest version.');
            }

            $before = self::state($finding);
            $after = $before;
            foreach (['status', 'due_on', 'linked_fix', 'accepted_until', 'accepted_reason'] as $field) {
                if (array_key_exists($field, $input)) {
                    $after[$field] = is_string($input[$field]) ? (trim($input[$field]) !== '' ? trim($input[$field]) : null) : $input[$field];
                }
            }
            if (array_key_exists('owner_id', $input)) {
                $after['owner_id'] = $input['owner_id'] !== null ? strtolower((string) $input['owner_id']) : null;
            }
            if (isset($input['retest']) && is_array($input['retest'])) {
                $after['retest_status'] = (string) $input['retest']['status'];
                if (array_key_exists('at', $input['retest'])) {
                    $after['retest_on'] = $input['retest']['at'];
                }
                if (array_key_exists('by', $input['retest'])) {
                    $after['retest_by'] = is_string($input['retest']['by']) && trim($input['retest']['by']) !== '' ? trim($input['retest']['by']) : null;
                }
            }

            $this->checkRules($before, $after, $staff);
            if ($after['status'] !== 'accepted_risk') {
                $after['accepted_until'] = null;
                $after['accepted_reason'] = null;
            }

            $finding->fill($after);
            $finding->version = $finding->version + 1;
            $finding->save();

            $this->events($finding, $before, $after, $note, $staff);
            $diff = AuditDiff::between($before, $after, 'security_finding');
            app(AuditLogger::class)->log('security_finding.updated', $finding, ['ref' => $finding->ref, 'version' => $finding->version] + ($diff !== [] ? ['diff' => $diff] : []),
                actor: $staff, tenantId: false, platform: true, connection: SecurityDb::name());

            return $finding->refresh();
        });
    }

    /**
     * @param  array<string, mixed>  $before
     * @param  array<string, mixed>  $after
     */
    private function checkRules(array $before, array $after, User $staff): void
    {
        $accepting = $after['status'] === 'accepted_risk' && ($before['status'] !== 'accepted_risk'
            || $before['accepted_until'] !== $after['accepted_until'] || $before['accepted_reason'] !== $after['accepted_reason']);
        if ($accepting) {
            $role = PlatformRole::tryFrom((string) $staff->platform_role);
            if ($role === null || ! $role->can(PlatformPermission::ManageSettings)) {
                throw self::rule('acceptance_forbidden', 'Only a super admin can accept a risk.');
            }
            if (! is_string($after['accepted_reason']) || mb_strlen(trim($after['accepted_reason'])) < self::NOTE_MIN) {
                throw self::rule('acceptance_reason', 'Explain why the risk is accepted.');
            }
            $today = CarbonImmutable::now()->startOfDay();
            $until = $after['accepted_until'] !== null ? CarbonImmutable::parse((string) $after['accepted_until'])->startOfDay() : null;
            if ($until === null || $until->lte($today) || $until->gt($today->addDays(self::ACCEPT_MAX_DAYS))) {
                throw self::rule('acceptance_expiry', 'An accepted risk expires within '.self::ACCEPT_MAX_DAYS.' days.');
            }
        }
        if ($after['status'] === 'fixed' && $before['status'] !== 'fixed'
            && ($after['retest_status'] !== 'passed' || $after['retest_on'] === null || $after['retest_by'] === null)) {
            throw self::rule('retest_required', 'A finding is fixed only after a passed retest (date and who).');
        }
    }

    /** @return array<string, mixed> */
    private static function state(SecurityFinding $f): array
    {
        return [
            'status' => $f->status,
            'owner_id' => $f->owner_id,
            'due_on' => FindingPresenter::date($f->getAttribute('due_on')),
            'retest_status' => $f->retest_status,
            'retest_on' => FindingPresenter::date($f->getAttribute('retest_on')),
            'retest_by' => $f->retest_by,
            'linked_fix' => $f->linked_fix,
            'accepted_until' => FindingPresenter::date($f->getAttribute('accepted_until')),
            'accepted_reason' => $f->accepted_reason,
        ];
    }

    /**
     * @param  array<string, mixed>  $before
     * @param  array<string, mixed>  $after
     */
    private function events(SecurityFinding $f, array $before, array $after, string $note, User $staff): void
    {
        $now = CarbonImmutable::now();
        $rows = [];
        $add = function (string $kind, ?string $from, ?string $to, ?string $text) use (&$rows, $f, $staff, $now): void {
            $rows[] = ['id' => strtolower((string) Str::ulid()), 'finding_id' => $f->id, 'kind' => $kind,
                'from' => $from !== null ? mb_substr($from, 0, 200) : null, 'to' => $to !== null ? mb_substr($to, 0, 200) : null,
                'note' => $text, 'actor_id' => $staff->id, 'created_at' => $now];
        };
        if ($before['status'] !== $after['status']) {
            $add('status', $before['status'], $after['status'], null);
        }
        if ($before['owner_id'] !== $after['owner_id']) {
            $names = SecurityDb::connection()->table('users')->whereIn('id', array_filter([$before['owner_id'], $after['owner_id']]))->pluck('name', 'id');
            $add('owner', $before['owner_id'] !== null ? (string) ($names[$before['owner_id']] ?? '') : null,
                $after['owner_id'] !== null ? (string) ($names[$after['owner_id']] ?? '') : null, null);
        }
        if ($before['due_on'] !== $after['due_on']) {
            $add('due', $before['due_on'], $after['due_on'], null);
        }
        if ($before['retest_status'] !== $after['retest_status'] || $before['retest_on'] !== $after['retest_on'] || $before['retest_by'] !== $after['retest_by']) {
            $add('retest', $before['retest_status'], $after['retest_status'], null);
        }
        $add('note', null, null, $note);
        SecurityDb::connection()->table('security_finding_events')->insert($rows);
    }

    public static function rule(string $rule, string $message): ApiException
    {
        return new ApiException(422, 'finding_rule', $message, ['rule' => $rule]);
    }
}
