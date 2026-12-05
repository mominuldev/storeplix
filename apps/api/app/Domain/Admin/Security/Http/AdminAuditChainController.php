<?php

declare(strict_types=1);

namespace App\Domain\Admin\Security\Http;

use App\Domain\Admin\Security\Http\Requests\StartVerificationRequest;
use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Identity\Models\User;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\AuditChain\AuditVerifications;
use App\Domain\Security\AuditChain\Jobs\VerifyAuditChainJob;
use App\Domain\Security\AuditChain\Models\AuditChainVerification;
use App\Domain\Security\SecurityDb;
use App\Domain\Shared\Http\ApiException;
use App\Domain\Tenancy\Support\AuditLogger;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;

/**
 * PHASE-9D §5.1: `/admin/audit-logs/chain` (AuditChainSummary, polled every 5 s while verifying), the verification list /
 * detail (`view_system_health`) and a staff-started run (`manage_incidents`, 202 queued, single flight → 409
 * `verification_running`, audited `audit_chain.verification_started`).
 */
final class AdminAuditChainController
{
    public function summary(AuditChainStatus $status): JsonResponse
    {
        return AdminPresenter::json(['data' => $status->summary()]);
    }

    public function index(Request $request): JsonResponse
    {
        $input = $request->validate([
            'cursor' => ['sometimes', 'nullable', 'string', 'max:512'],
            'per_page' => ['sometimes', 'integer', 'min:1', 'max:100'],
        ]);
        $page = SecurityDb::query(AuditChainVerification::class)->orderByDesc('number')
            ->cursorPaginate((int) ($input['per_page'] ?? 25), ['*'], 'cursor', $input['cursor'] ?? null);

        return AdminPresenter::json([
            'data' => AuditChainStatus::presentMany(array_values($page->items())),
            'meta' => [
                'next_cursor' => $page->nextCursor()?->encode(),
                'prev_cursor' => $page->previousCursor()?->encode(),
                'per_page' => $page->perPage(),
            ],
        ]);
    }

    public function show(string $verification): JsonResponse
    {
        $run = SecurityDb::query(AuditChainVerification::class)->find(strtolower($verification))
            ?? throw new ApiException(404, 'not_found', 'Resource not found.');

        return AdminPresenter::json(['data' => AuditChainStatus::presentMany([$run])[0]]);
    }

    public function start(StartVerificationRequest $request, AuditLogger $audit): JsonResponse
    {
        /** @var User $staff */
        $staff = $request->user();
        $scope = (string) $request->validated('scope');
        $tenantId = $scope === 'tenant' ? strtolower((string) $request->validated('tenant_id')) : null;
        if ($tenantId !== null && ! SecurityDb::connection()->table('tenants')->where('id', $tenantId)->exists()) {
            throw ValidationException::withMessages(['tenant_id' => ['This shop does not exist.']]);
        }

        $run = AuditVerifications::queue($scope, $tenantId, 'staff', (string) $staff->id);
        $audit->log('audit_chain.verification_started', null, array_filter([
            'verification' => 'VER-'.$run->number, 'scope' => $scope, 'verified_tenant_id' => $tenantId,
        ]), actor: $staff, tenantId: false, platform: true);
        VerifyAuditChainJob::dispatch($run->id)->afterCommit();

        $run->refresh();

        return AdminPresenter::json(['data' => AuditChainStatus::presentMany([$run])[0]], 202);
    }
}
