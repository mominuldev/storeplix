<?php

declare(strict_types=1);

namespace App\Support\Observability\Middleware;

use App\Domain\Identity\Models\User;
use App\Support\Observability\LogContext;
use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Illuminate\Support\Facades\Log;
use Symfony\Component\HttpFoundation\Response;

/**
 * PHASE-9A P9A-6: one `http.request` line per API request at terminate — method, route name (or `unmatched`), status,
 * duration, client IP (trusted-proxy aware) and response bytes; request id / tenant / user come from Context. Never the
 * query string, body or headers. Readiness and the metrics scrape log at `debug` only (§4.2). Clears the log context
 * afterwards (worker / Octane safe).
 */
final class LogRequest
{
    private const QUIET_ROUTES = ['health', 'health.ready', 'internal.metrics'];

    public function handle(Request $request, Closure $next): Response
    {
        return $next($request);
    }

    /** The authenticated user (already resolved by the route's auth, never resolved here): staff on /admin, else merchant. */
    private static function rememberUser(Request $request): void
    {
        $guard = Auth::guard();
        if (! $guard->hasUser()) {
            return;
        }
        $user = $guard->user();
        if ($user !== null) {
            LogContext::user((string) $user->getAuthIdentifier(), $user instanceof User && $user->platform_role !== null && $request->is('api/v1/admin/*'));
        }
    }

    public function terminate(Request $request, Response $response): void
    {
        try {
            if (! $request->is('api/*')) {
                return;
            }
            $route = RecordHttpMetrics::routeName($request);
            self::rememberUser($request);
            $content = $response->getContent();
            Log::log(in_array($route, self::QUIET_ROUTES, true) ? 'debug' : 'info', 'http.request', [
                'method' => $request->getMethod(),
                'route' => $route,
                'status' => $response->getStatusCode(),
                'duration_ms' => (int) round(RecordHttpMetrics::seconds($request) * 1000),
                'ip' => $request->ip(),
                'bytes' => is_string($content) ? strlen($content) : null,
            ]);
        } finally {
            LogContext::flush();
        }
    }
}
