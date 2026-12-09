<?php

declare(strict_types=1);

namespace App\Domain\Admin\Audit\Http;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Admin\Tenants\TenantDirectory;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Tenancy\Models\AuditLog;
use App\Domain\Tenancy\Support\AuditChanges;
use App\Domain\Tenancy\Support\PlatformDb;
use App\Domain\Tenancy\Support\ReplicaDb;
use Illuminate\Contracts\Pagination\CursorPaginator;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Validation\Rule;

/**
 * PHASE-8-1 §6.5 platform audit log (`39:16118`) and the merchant-detail Audit tab, on the admin connection (P8-6),
 * cursor pagination newest first. Staff see actor names and e-mails (the merchant log hides them, S81).
 * PHASE-9C §2.2 (Q425): the rows and actor names are read from the replica when it is healthy (ReplicaDb, platform
 * role); the tenant lookup (404) and the shop references stay on the primary.
 * PHASE-9D §5.2: rows gain `request_id`, `chain` (AuditChainState: sealed | pending | legacy | broken) and `changes[]`
 * (AuditChanges::present); new filter `filter[chain_status]`. The same filters drive the CSV export
 * (AdminAuditExportController).
 */
class AdminAuditLogController
{
    public function index(Request $request): JsonResponse
    {
        return $this->list($request, null);
    }

    public function forTenant(Request $request, string $tenant): JsonResponse
    {
        return $this->list($request, (string) TenantDirectory::find($tenant)->id);
    }

    private function list(Request $request, ?string $tenantId): JsonResponse
    {
        $input = $request->validate(self::rules() + [
            'cursor' => ['sometimes', 'nullable', 'string', 'max:512'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:100'],
        ]);
        $filter = (array) ($input['filter'] ?? []);
        $tenantId ??= isset($filter['tenant']) ? strtolower($filter['tenant']) : null;

        $chain = ['cutover' => AuditChainStatus::cutoverText(), 'broken' => AuditChainStatus::brokenIds()];
        [$page, $rows, $actors] = app(ReplicaDb::class)->platformRead(fn (?string $connection) => $this->page($connection, $input, $filter, $tenantId, $chain));
        $shops = AdminPresenter::shopRefs($rows->pluck('tenant_id')->filter()->map(fn ($id) => (string) $id)->values()->all());

        return AdminPresenter::json([
            'data' => $rows->map(fn (AuditLog $log) => self::row($log, $actors->all(), $shops, $chain))->all(),
            'meta' => [
                'next_cursor' => $page->nextCursor()?->encode(),
                'prev_cursor' => $page->previousCursor()?->encode(),
                'per_page' => $page->perPage(),
            ],
        ]);
    }

    /**
     * @param  array<string, mixed>  $input
     * @param  array<string, mixed>  $filter
     * @param  array{cutover: string|null, broken: list<string>}  $chain
     * @return array{0: CursorPaginator<int, AuditLog>, 1: Collection<int, AuditLog>, 2: Collection<string, object>}
     */
    private function page(?string $connection, array $input, array $filter, ?string $tenantId, array $chain): array
    {
        // cross-tenant: admin audit log
        $query = ReplicaDb::on(PlatformDb::reroute(AuditLog::query()), $connection);
        self::applyFilters($query, $filter, $tenantId, $chain);

        $page = $query->orderByDesc('created_at')->orderByDesc('id')
            ->cursorPaginate((int) ($input['per_page'] ?? 25), ['*'], 'cursor', $input['cursor'] ?? null);
        $rows = collect($page->items());

        $db = $connection !== null ? DB::connection($connection) : PlatformDb::connection();
        $actors = $db->table('users')->whereIn('id', $rows->pluck('actor_id')->filter()->unique()->values()->all())
            ->get(['id', 'name', 'email'])->keyBy('id');

        return [$page, $rows, $actors];
    }

    /** @return array<string, mixed> list filters (shared with the CSV export) */
    public static function rules(): array
    {
        $ulid = 'regex:/^[0-9A-Za-z]{26}$/';

        return [
            'filter' => ['sometimes', 'array'],
            'filter.tenant' => ['sometimes', 'string', $ulid],
            'filter.actor' => ['sometimes', 'string', $ulid],
            'filter.actor_type' => ['sometimes', 'string', Rule::in(['user', 'system', 'platform_user'])],
            'filter.action' => ['sometimes', 'string', 'max:64', 'regex:/^[a-z0-9_.]+$/'],
            'filter.from' => ['sometimes', 'date_format:Y-m-d'],
            'filter.to' => ['sometimes', 'date_format:Y-m-d'],
            'filter.impersonation' => ['sometimes', 'boolean'],
            'filter.chain_status' => ['sometimes', 'string', Rule::in(['sealed', 'pending', 'legacy', 'broken'])],
        ];
    }

    /**
     * @param  Builder<AuditLog>  $query
     * @param  array<string, mixed>  $filter
     * @param  array{cutover: string|null, broken: list<string>}  $chain
     */
    public static function applyFilters(Builder $query, array $filter, ?string $tenantId, array $chain): void
    {
        if ($tenantId !== null) {
            $query->where('tenant_id', $tenantId);
        }
        if (isset($filter['actor'])) {
            $query->where('actor_id', strtolower($filter['actor']));
        }
        if (isset($filter['actor_type'])) {
            $query->where('actor_type', $filter['actor_type']);
        }
        if (isset($filter['action'])) {
            $query->where('action', 'like', $filter['action'].'%'); // input limited to [a-z0-9_.]
        }
        if (isset($filter['from'])) {
            $query->where('created_at', '>=', Carbon::parse($filter['from'])->startOfDay());
        }
        if (isset($filter['to'])) {
            $query->where('created_at', '<=', Carbon::parse($filter['to'])->endOfDay());
        }
        if (filter_var($filter['impersonation'] ?? false, FILTER_VALIDATE_BOOLEAN)) {
            $query->where(fn ($q) => $q->where('action', 'like', 'admin.impersonation%')->orWhereNotNull('meta->impersonation_id'));
        }
        // PHASE-9D §5.2: broken = rows named by the newest finished verification when it failed.
        $cutover = $chain['cutover'] ?? '9999-12-31 23:59:59';
        match ($filter['chain_status'] ?? null) {
            'sealed' => $query->whereNotNull('row_hash')->when($chain['broken'] !== [], fn ($q) => $q->whereNotIn('id', $chain['broken'])),
            'pending' => $query->whereNull('row_hash')->where('created_at', '>=', $cutover),
            'legacy' => $query->whereNull('row_hash')->where('created_at', '<', $cutover),
            'broken' => $chain['broken'] === [] ? $query->whereRaw('1 = 0') : $query->whereIn('id', $chain['broken']),
            default => null,
        };
    }

    /**
     * @param  array<string, object>  $actors
     * @param  array<string, array{id: string, name: string, slug: string}>  $shops
     * @param  array{cutover: string|null, broken: list<string>}  $chain
     * @return array<string, mixed> AdminAuditEntry
     */
    public static function row(AuditLog $log, array $actors, array $shops, array $chain): array
    {
        $meta = $log->meta ?? [];
        $actor = $log->actor_id !== null ? ($actors[$log->actor_id] ?? null) : null;

        return [
            'id' => $log->id,
            'action' => $log->action,
            'actor' => [
                'type' => $log->actor_type ?? 'system',
                'id' => $log->actor_id,
                'name' => $actor?->name,
                'email' => $actor?->email,
            ],
            'tenant' => $log->tenant_id !== null ? ($shops[$log->tenant_id] ?? ['id' => $log->tenant_id, 'name' => '', 'slug' => '']) : null,
            'subject' => $log->subject_type && $log->subject_id ? ['type' => $log->subject_type, 'id' => $log->subject_id] : null,
            'reason' => is_string($meta['reason'] ?? null) ? $meta['reason'] : null,
            'ip' => $log->ip,
            'user_agent' => $log->user_agent,
            'meta' => $meta === [] ? null : $meta,
            'impersonation_id' => is_string($meta['impersonation_id'] ?? null) ? $meta['impersonation_id'] : null,
            'created_at' => AdminPresenter::ts($log->created_at),
            'request_id' => $log->request_id,
            'chain' => AuditChainStatus::rowState((object) $log->getAttributes(), $chain['cutover'], $chain['broken']),
            'changes' => AuditChanges::present($meta === [] ? null : $meta),
        ];
    }
}
