<?php

declare(strict_types=1);

/*
 * PHASE-9A §10.1 (owner API): integration health and incidents. Included from routes/api.php inside the `v1` prefix.
 * Stack: see routes/admin.php (auth:sanctum, surface:admin, platform, platform.ip, throttle:admin). Reads need
 * `view_system_health` (every staff role) and `throttle:admin-health` (60/min per staff); writes need
 * `manage_incidents` (super_admin, support), `throttle:admin-write` and `throttle:admin-incident-write` (30/min per
 * staff). Never reads X-Tenant-Id; incident ids must be ULIDs (404 otherwise).
 */

use App\Domain\Backups\Http\AdminBackupsController;
use App\Domain\Observability\Http\AdminHealthController;
use App\Domain\Observability\Incidents\Http\AdminIncidentController;
use Illuminate\Support\Facades\Route;

Route::prefix('admin')->middleware(['auth:sanctum', 'surface:admin', 'platform', 'platform.ip', 'throttle:admin'])->group(function (): void {
    $i = ['incident' => '[0-9A-Za-z]{26}'];

    Route::middleware(['platform.can:view_system_health', 'throttle:admin-health'])->group(function () use ($i): void {
        Route::get('health', [AdminHealthController::class, 'overview'])->name('admin.health.overview');
        Route::get('health/summary', [AdminHealthController::class, 'summary'])->name('admin.health.summary');
        Route::get('incidents', [AdminIncidentController::class, 'index'])->name('admin.incidents.index');
        Route::get('incidents/{incident}', [AdminIncidentController::class, 'show'])->where($i)->name('admin.incidents.show');
        Route::get('incidents/{incident}/metrics', [AdminIncidentController::class, 'metrics'])->where($i)->name('admin.incidents.metrics');
        // Phase 9b (PHASE-9B §7): backups, runs and restore drills — read-only (no write route exists, S368).
        Route::get('backups', [AdminBackupsController::class, 'overview'])->name('admin.backups.overview');
        Route::get('backups/runs', [AdminBackupsController::class, 'runs'])->name('admin.backups.runs');
        Route::get('backups/drills', [AdminBackupsController::class, 'drills'])->name('admin.backups.drills');
        Route::get('backups/drills/{drill}', [AdminBackupsController::class, 'drill'])->name('admin.backups.drills.show');
    });

    Route::middleware('platform.can:manage_incidents')->group(function () use ($i): void {
        Route::get('incidents/owners', [AdminIncidentController::class, 'owners'])->name('admin.incidents.owners');
        Route::middleware(['throttle:admin-write', 'throttle:admin-incident-write'])->group(function () use ($i): void {
            Route::post('incidents', [AdminIncidentController::class, 'store'])->name('admin.incidents.store');
            Route::patch('incidents/{incident}', [AdminIncidentController::class, 'update'])->where($i)->name('admin.incidents.update');
            Route::post('incidents/{incident}/updates', [AdminIncidentController::class, 'postUpdate'])->where($i)->name('admin.incidents.updates.store');
            Route::post('incidents/{incident}/notes', [AdminIncidentController::class, 'note'])->where($i)->name('admin.incidents.notes.store');
            Route::post('incidents/{incident}/resolve', [AdminIncidentController::class, 'resolve'])->where($i)->name('admin.incidents.resolve');
        });
    });
});
