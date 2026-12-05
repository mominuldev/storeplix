<?php

declare(strict_types=1);

namespace App\Domain\Admin\Audit\Http;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\DataTransfer\Csv\CsvCell;
use App\Domain\Identity\Models\User;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Shared\Http\ApiException;
use App\Domain\Tenancy\Models\AuditLog;
use App\Domain\Tenancy\Support\AuditLogger;
use App\Domain\Tenancy\Support\PlatformDb;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\StreamedResponse;

/**
 * PHASE-9D P9D-26 (S407): `GET /admin/audit-logs/export` — `manage_settings` (bulk e-mails / IPs), throttle `audit-export`
 * (5/hour per staff). The list filters of /admin/audit-logs (no cursor), at most 50,000 rows (else 422 `export_too_large`
 * + details.limit), streamed newest first on the platform connection (primary), every cell through CsvCell::safe (formula
 * neutralisation). Audited `audit_logs.exported` with the filters and the row count before streaming starts.
 */
final class AdminAuditExportController
{
    public const COLUMNS = [
        'id', 'created_at', 'action', 'actor_type', 'actor_id', 'actor_name', 'actor_email', 'tenant_id', 'tenant_name',
        'subject_type', 'subject_id', 'reason', 'impersonation_id', 'ip', 'user_agent', 'request_id',
        'chain_status', 'chain_key', 'chain_seq', 'row_hash', 'prev_hash', 'meta',
    ];

    public function __invoke(Request $request, AuditLogger $audit): StreamedResponse
    {
        $input = $request->validate(AdminAuditLogController::rules());
        $filter = (array) ($input['filter'] ?? []);
        $tenantId = isset($filter['tenant']) ? strtolower((string) $filter['tenant']) : null;
        $chain = ['cutover' => AuditChainStatus::cutoverText(), 'broken' => AuditChainStatus::brokenIds()];
        $max = (int) config('audit.export.max_rows', 50000);

        $query = fn () => tap(PlatformDb::reroute(AuditLog::query()), fn ($q) => AdminAuditLogController::applyFilters($q, $filter, $tenantId, $chain)); // cross-tenant: admin audit export
        $count = (int) PlatformDb::connection()->query()->fromSub($query()->select('id')->limit($max + 1)->toBase(), 'c')->count();
        if ($count > $max) {
            throw new ApiException(422, 'export_too_large', 'More than '.number_format($max).' entries match. Narrow the filters and try again.', ['limit' => $max]);
        }

        /** @var User $staff */
        $staff = $request->user();
        $audit->log('audit_logs.exported', null, ['filters' => $filter, 'row_count' => $count], actor: $staff, tenantId: false, platform: true);

        $filename = 'audit-log-'.now()->utc()->format('Ymd-His').'.csv';

        return new StreamedResponse(function () use ($query, $chain): void {
            $out = fopen('php://output', 'wb');
            fputcsv($out, self::COLUMNS, escape: '');
            $query()->orderByDesc('created_at')->orderByDesc('id')->chunk(1000, function ($rows) use ($out, $chain): void {
                $actors = PlatformDb::connection()->table('users')->whereIn('id', $rows->pluck('actor_id')->filter()->unique()->values()->all())
                    ->get(['id', 'name', 'email'])->keyBy('id')->all();
                $shops = AdminPresenter::shopRefs($rows->pluck('tenant_id')->filter()->map(fn ($id) => (string) $id)->values()->all());
                foreach ($rows as $log) {
                    $entry = AdminAuditLogController::row($log, $actors, $shops, $chain);
                    $line = [
                        $entry['id'], $entry['created_at'], $entry['action'], $entry['actor']['type'], $entry['actor']['id'],
                        $entry['actor']['name'], $entry['actor']['email'], $entry['tenant']['id'] ?? null, $entry['tenant']['name'] ?? null,
                        $entry['subject']['type'] ?? null, $entry['subject']['id'] ?? null, $entry['reason'], $entry['impersonation_id'],
                        $entry['ip'], $entry['user_agent'], $entry['request_id'], $entry['chain']['status'], $entry['chain']['chain_key'],
                        $entry['chain']['seq'], $entry['chain']['hash'], $entry['chain']['prev_hash'],
                        $entry['meta'] !== null ? json_encode($entry['meta'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) : null,
                    ];
                    fputcsv($out, array_map(fn ($v) => is_int($v) ? CsvCell::number($v) : CsvCell::safe((string) ($v ?? '')), $line), escape: '');
                }
            });
            fclose($out);
        }, 200, [
            'Content-Type' => 'text/csv; charset=UTF-8',
            'Content-Disposition' => 'attachment; filename="'.$filename.'"',
            'Cache-Control' => 'private, no-store',
            'X-Content-Type-Options' => 'nosniff',
        ]);
    }
}
