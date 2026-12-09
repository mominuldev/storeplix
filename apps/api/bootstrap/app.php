<?php

use App\Domain\Admin\Http\Middleware\PlatformIpAllowlist;
use App\Domain\Admin\Http\Middleware\RequirePlatformPermission;
use App\Domain\Admin\Http\Middleware\RequirePlatformStaff;
use App\Domain\Admin\Impersonation\Http\ReadOnlyImpersonation;
use App\Domain\Developer\External\Http\Middleware\AuthenticateApiKey;
use App\Domain\Developer\External\Http\Middleware\RequireApiScope;
use App\Domain\Identity\Http\Middleware\EnforceAbsoluteSessionExpiry;
use App\Domain\Identity\Http\Middleware\RequireStatefulRequest;
use App\Domain\Identity\Http\Middleware\RequireSurface;
use App\Domain\Security\Http\SecurityHeaders;
use App\Domain\Shared\Http\ApiExceptionRenderer;
use App\Domain\Stores\Http\Middleware\ResolveStorefront;
use App\Domain\Tenancy\Authorization\RequirePermission;
use App\Domain\Tenancy\Middleware\ResetDatabaseTenant;
use App\Domain\Tenancy\Middleware\ResolveTenant;
use App\Domain\Tenancy\Middleware\SetDatabaseUser;
use App\Support\Observability\Middleware\AssignRequestId;
use App\Support\Observability\Middleware\LogRequest;
use App\Support\Observability\Middleware\RecordHttpMetrics;
use Illuminate\Contracts\Auth\Middleware\AuthenticatesRequests;
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Request;
use Illuminate\Routing\Middleware\SubstituteBindings;
use Illuminate\Routing\Middleware\ThrottleRequests;
use Sentry\Laravel\Integration;
use Symfony\Component\HttpKernel\Exception\HttpException;
use Symfony\Component\HttpKernel\Exception\HttpExceptionInterface;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        api: __DIR__.'/../routes/api.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware): void {
        $middleware->alias([
            'tenant' => ResolveTenant::class,
            'storefront' => ResolveStorefront::class,
            'stateful' => RequireStatefulRequest::class,
            // Phase 8.1 (PHASE-8-1 P8-1, §2.1, P8-19)
            'surface' => RequireSurface::class,
            'platform' => RequirePlatformStaff::class,
            'platform.can' => RequirePlatformPermission::class,
            'platform.ip' => PlatformIpAllowlist::class,
            // Phase 8.3 (PHASE-8-3 P83-4): `perm:<key>|…` / `perm:base` on every tenant route
            'perm' => RequirePermission::class,
            // Phase 8.4 (PHASE-8-4 §3): external API key auth + `scope:<scope>` on every /external route
            'apikey' => AuthenticateApiKey::class,
            'scope' => RequireApiScope::class,
        ]);

        // Phase 4.7 (§7.2): same-origin cookie sessions for the SPAs (exact stateful domain list) with the absolute
        // 7-day session expiry. 4.7c: Bearer tokens are no longer read (AppServiceProvider) and sign-in is stateful-only.
        $middleware->statefulApi();
        $middleware->api(append: [ReadOnlyImpersonation::class, EnforceAbsoluteSessionExpiry::class, SetDatabaseUser::class]); // P8-10: ReadOnlyImpersonation before the session expiry (owner API-3)

        // Phase 5b (RLS, PHASE-5B-CONTRACT §2.5): empty app.tenant_id / app.user_id at the start of every request;
        // app.user_id right after auth:sanctum (before ResolveTenant looks up the membership).
        // Phase 9a (PHASE-9A P9A-4, P9A-6, §4.3): request id, metrics and the access log, right after the RLS reset
        // (which stays first, RlsBypassArchTest). Prepends stack: this list ends up after ResetDatabaseTenant.
        // PHASE-9D §2.3 (P9D-6, S392): SecurityHeaders right after them (outside TrustProxies / ValidatePostSize, so 404/405/
        // 413/429 answers and the global middleware's own errors carry the headers too).
        $middleware->prepend([AssignRequestId::class, RecordHttpMetrics::class, LogRequest::class, SecurityHeaders::class]);
        $middleware->prepend(ResetDatabaseTenant::class);
        $middleware->appendToPriorityList(AuthenticatesRequests::class, SetDatabaseUser::class);

        // X-Forwarded-* from the Nginx / Vite proxy in front of the API: PHASE-9D P9D-10 (Q428, S397) — the framework's
        // TrustProxies reads `config('trustedproxy.proxies')` (TRUSTED_PROXIES) per request, so cached config keeps it.
        // Never read env() here: with `php artisan optimize` it returns null and every client shares the proxy's IP.

        // Tenant context must exist before route-model binding runs tenant-scoped queries.
        $middleware->prependToPriorityList(SubstituteBindings::class, ResolveTenant::class);
        $middleware->prependToPriorityList(SubstituteBindings::class, ResolveStorefront::class);

        // Phase 8.1 (P8-1, S67/S68/S75): the session surface is checked before the tenant lookup, and every platform
        // check runs before route-model binding, so a refused caller never learns whether an id exists (403, not 404).
        $middleware->prependToPriorityList(ResolveTenant::class, RequireSurface::class);
        $middleware->prependToPriorityList(SubstituteBindings::class, RequirePlatformStaff::class);
        $middleware->prependToPriorityList(SubstituteBindings::class, PlatformIpAllowlist::class);
        $middleware->prependToPriorityList(SubstituteBindings::class, RequirePlatformPermission::class);

        // Phase 8.3 (P83-4): permissions are checked after the tenant AND after route-model binding (foreign ids → 404).
        $middleware->appendToPriorityList(SubstituteBindings::class, RequirePermission::class);

        // Phase 8.4 (P84-4): the API key (tenant context) before the throttle (the external-api limiter keys by key id) and
        // before route-model binding; the scope check after binding (foreign ids → 404 first), like `perm`.
        $middleware->prependToPriorityList(ThrottleRequests::class, AuthenticateApiKey::class);
        $middleware->appendToPriorityList(SubstituteBindings::class, RequireApiScope::class);

        // API clients never get redirected to a login page.
        $middleware->redirectGuestsTo(fn (Request $request) => $request->is('api/*') ? null : '/');
    })
    ->withExceptions(function (Exceptions $exceptions): void {
        $exceptions->shouldRenderJsonWhen(
            fn (Request $request) => $request->is('api/*') || $request->expectsJson(),
        );

        $exceptions->render(fn (Throwable $e, Request $request) => (new ApiExceptionRenderer)($e, $request));

        // Phase 9a (PHASE-9A P9A-9, §3.1): 5xx HTTP / ApiException errors are reported (log + Sentry); 4xx (validation,
        // auth, 403/404, throttling, domain errors < 500) are not. Sentry is a no-op while SENTRY_LARAVEL_DSN is empty.
        $exceptions->stopIgnoring(HttpException::class);
        $exceptions->dontReportWhen(fn (Throwable $e) => $e instanceof HttpExceptionInterface && $e->getStatusCode() < 500);
        Integration::handles($exceptions);
    })->create();
