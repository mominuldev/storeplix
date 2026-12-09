<?php

declare(strict_types=1);

/*
 * PHASE-9D §5.1 (9d-B, owner API): Security page, audit chain and audit-log export. Included from routes/api.php inside
 * the `v1` prefix. Stack: see routes/admin.php (auth:sanctum, surface:admin, platform, platform.ip, throttle:admin).
 * Permissions per P9D-22: reads `view_system_health` (+ `throttle:admin-health`); pentest finding rows / drawer and
 * starting a verification `manage_incidents` (accepted_risk also `manage_settings`, checked in the service); CSV export
 * `manage_settings` + `throttle:audit-export` (5/hour per staff). Never reads X-Tenant-Id; ids must be ULIDs.
 */

use App\Domain\Admin\Audit\Http\AdminAuditExportController;
use App\Domain\Admin\Security\Http\AdminAuditChainController;
use App\Domain\Admin\Security\Http\AdminSecurityController;
use Illuminate\Support\Facades\Route;

Route::prefix('admin')->middleware(['auth:sanctum', 'surface:admin', 'platform', 'platform.ip', 'throttle:admin'])->group(function (): void {
    $ulid = '[0-9A-Za-z]{26}';

    Route::middleware(['platform.can:view_system_health', 'throttle:admin-health'])->group(function () use ($ulid): void {
        Route::get('security', [AdminSecurityController::class, 'overview'])->name('admin.security.overview');
        Route::get('security/advisories', [AdminSecurityController::class, 'advisories'])->name('admin.security.advisories');
        Route::get('security/csp-violations', [AdminSecurityController::class, 'cspViolations'])->name('admin.security.csp-violations');
        Route::get('audit-logs/chain', [AdminAuditChainController::class, 'summary'])->name('admin.audit-logs.chain');
        Route::get('audit-logs/verifications', [AdminAuditChainController::class, 'index'])->name('admin.audit-logs.verifications.index');
        Route::get('audit-logs/verifications/{verification}', [AdminAuditChainController::class, 'show'])->where('verification', $ulid)
            ->name('admin.audit-logs.verifications.show');
    });

    Route::middleware('platform.can:manage_incidents')->group(function () use ($ulid): void {
        Route::middleware('throttle:admin-health')->group(function () use ($ulid): void {
            Route::get('security/findings', [AdminSecurityController::class, 'findings'])->name('admin.security.findings.index');
            Route::get('security/findings/{finding}', [AdminSecurityController::class, 'finding'])->where('finding', $ulid)
                ->name('admin.security.findings.show');
        });
        Route::middleware('throttle:admin-write')->group(function () use ($ulid): void {
            Route::patch('security/findings/{finding}', [AdminSecurityController::class, 'updateFinding'])->where('finding', $ulid)
                ->name('admin.security.findings.update');
            Route::post('audit-logs/verifications', [AdminAuditChainController::class, 'start'])->name('admin.audit-logs.verifications.store');
        });
    });

    Route::get('audit-logs/export', AdminAuditExportController::class)
        ->middleware(['platform.can:manage_settings', 'throttle:audit-export'])->name('admin.audit-logs.export');
});
