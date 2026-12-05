<?php

namespace App\Domain\Audit\Http\Controllers;

use App\Domain\Audit\Http\Requests\ListAuditLogsRequest;
use App\Domain\Automations\Models\Automation;
use App\Domain\Developer\ApiKeys\Models\ApiKey;
use App\Domain\Identity\Models\User;
use App\Domain\Tenancy\Models\AuditLog;
use App\Domain\Tenancy\Support\ReplicaDb;
use App\Domain\Tenancy\TenantContext;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Carbon;

/**
 * GET /audit-logs — only this tenant's rows (account-level rows with tenant_id null are never listed).
 * audit_logs is not globally scoped (tenant_id nullable), so the filter here is explicit.
 * PHASE-9C §2.2 (Q425): read from the replica when it is healthy (ReplicaDb; RLS and the tenant filter still apply).
 */
class AuditLogController
{
    public const PLATFORM_ACTOR = 'platform_user';

    public const PLATFORM_ACTOR_NAME = 'Store Plix support';

    public function __invoke(ListAuditLogsRequest $request, TenantContext $context, ReplicaDb $replica): JsonResponse
    {
        $filter = $request->validated('filter', []);
        $perPage = (int) $request->validated('per_page', 25);
        $tenantId = $context->requireId();

        return $replica->tenantRead(fn (?string $connection) => $this->list($connection, $tenantId, $filter, $perPage));
    }

    /** @param array<string, mixed> $filter */
    private function list(?string $connection, string $tenantId, array $filter, int $perPage): JsonResponse
    {
        $query = AuditLog::on($connection)->where('tenant_id', $tenantId);

        if (isset($filter['action'])) {
            $actions = array_filter(array_map('trim', explode(',', $filter['action'])));
            $query->where(function ($q) use ($actions) {
                foreach ($actions as $action) {
                    str_ends_with($action, '*')
                        ? $q->orWhere('action', 'like', rtrim($action, '*').'%') // input limited to [a-z0-9_.*,]
                        : $q->orWhere('action', $action);
                }
            });
        }
        if (isset($filter['actor_id'])) {
            // S81: staff ids are never exposed, so they can't be filtered on either.
            $query->where('actor_id', strtolower($filter['actor_id']))->where('actor_type', '!=', 'platform_user');
        }
        if (isset($filter['actor_type'])) {
            $query->where('actor_type', $filter['actor_type']);
        }
        if (isset($filter['subject_type'])) {
            $query->where('subject_type', $filter['subject_type']);
        }
        if (isset($filter['subject_id'])) {
            $query->where('subject_id', strtolower($filter['subject_id']));
        }
        if (isset($filter['created_at']['gte'])) {
            $query->where('created_at', '>=', Carbon::parse($filter['created_at']['gte'])->utc());
        }
        if (isset($filter['created_at']['lte'])) {
            $query->where('created_at', '<=', Carbon::parse($filter['created_at']['lte'])->utc());
        }

        $page = $query->orderByDesc('created_at')->orderByDesc('id')->paginate($perPage);

        $actorNames = User::on($connection)
            ->whereIn('id', $page->getCollection()->where('actor_type', 'user')->pluck('actor_id')->filter()->unique())
            ->pluck('name', 'id');
        // PHASE-8-4: API key actors are named "API: <key name>" (keys are never deleted; revoked ones keep their name).
        $keyIds = $page->getCollection()->where('actor_type', 'api_key')->pluck('actor_id')->filter()->unique();
        if ($keyIds->isNotEmpty()) {
            $actorNames = $actorNames->union(ApiKey::on($connection)->whereIn('id', $keyIds)->pluck('name', 'id')->map(fn ($n) => 'API: '.$n));
        }
        // PHASE-8-6 C13: an automation actor is named after the automation.
        $automationIds = $page->getCollection()->where('actor_type', 'automation')->pluck('actor_id')->filter()->unique();
        if ($automationIds->isNotEmpty()) {
            $actorNames = $actorNames->union(Automation::on($connection)->whereIn('id', $automationIds)->pluck('name', 'id'));
        }

        return new JsonResponse([
            'data' => $page->getCollection()->map(fn (AuditLog $log) => self::row($log, $actorNames->all()))->all(),
            'meta' => [
                'current_page' => $page->currentPage(),
                'per_page' => $page->perPage(),
                'total' => $page->total(),
                'last_page' => $page->lastPage(),
            ],
        ]);
    }

    /**
     * PHASE-8-1 P8-8 / S81: a platform actor is shown as "Store Plix support" — never the staff member's id, name,
     * email, IP, user agent or platform role.
     *
     * @param  array<string, string>  $actorNames
     * @return array<string, mixed>
     */
    private static function row(AuditLog $log, array $actorNames): array
    {
        $platform = $log->actor_type === self::PLATFORM_ACTOR;
        $meta = $log->meta ?? [];
        if ($platform) {
            unset($meta['platform_role']);
        }

        return [
            'id' => $log->id,
            'action' => $log->action,
            'actor' => match (true) {
                $log->actor_type === null => null,
                $platform => ['type' => self::PLATFORM_ACTOR, 'id' => null, 'name' => self::PLATFORM_ACTOR_NAME],
                default => [
                    'type' => $log->actor_type,
                    'id' => $log->actor_id,
                    'name' => $log->actor_id ? ($actorNames[$log->actor_id] ?? null) : null,
                ],
            },
            'subject' => $log->subject_type && $log->subject_id ? ['type' => $log->subject_type, 'id' => $log->subject_id] : null,
            'meta' => (object) $meta,
            'ip' => $platform ? null : $log->ip,
            'user_agent' => $platform ? null : $log->user_agent,
            'created_at' => $log->created_at?->toIso8601ZuluString(),
        ];
    }
}
