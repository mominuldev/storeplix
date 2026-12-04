<?php

declare(strict_types=1);

use App\Domain\Security\Http\CspReportController;
use Illuminate\Support\Facades\Route;
use Laravel\Sanctum\Http\Middleware\EnsureFrontendRequestsAreStateful;

/*
| PHASE-9D §2.5 / §5.1 (9d-A): CSP violation report intake. Included inside the `/api/v1` group of routes/api.php.
| The SPA route is public: no session, so no CSRF (browsers post reports without the XSRF header) — the stateful
| Sanctum middleware is removed for it. The storefront route goes through the storefront key + host middleware.
*/

Route::post('csp-reports', [CspReportController::class, 'spa'])
    ->withoutMiddleware(EnsureFrontendRequestsAreStateful::class)
    ->middleware('throttle:csp-reports')
    ->name('csp-reports.store');

Route::post('storefront/csp-reports', [CspReportController::class, 'storefront'])
    ->middleware(['storefront', 'throttle:csp-reports'])
    ->name('storefront.csp-reports.store');
