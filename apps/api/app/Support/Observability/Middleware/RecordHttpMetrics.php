<?php

declare(strict_types=1);

namespace App\Support\Observability\Middleware;

use App\Support\Observability\Metrics\MetricsRegistry;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * PHASE-9A §4.3: counts every /api request after the response is sent (`terminate`): route NAME (never the URI), method,
 * status class and duration — one pipelined store round trip. The metrics scrape itself is not counted.
 */
final class RecordHttpMetrics
{
    public const START_ATTRIBUTE = 'observability.started_at';

    public function __construct(private readonly MetricsRegistry $metrics) {}

    public function handle(Request $request, Closure $next): Response
    {
        $request->attributes->set(self::START_ATTRIBUTE, hrtime(true));

        return $next($request);
    }

    public function terminate(Request $request, Response $response): void
    {
        if (! $request->is('api/*')) {
            return;
        }
        $route = self::routeName($request);
        if ($route === 'internal.metrics') {
            return;
        }
        $this->metrics->recordHttp($route, $request->getMethod(), $response->getStatusCode(), self::seconds($request));
    }

    public static function routeName(Request $request): string
    {
        $route = $request->route();
        if ($route === null || is_string($route)) {
            return 'unmatched';
        }

        return $route->getName() ?? 'unnamed';
    }

    public static function seconds(Request $request): float
    {
        $start = $request->attributes->get(self::START_ATTRIBUTE);
        if (is_int($start)) {
            return max(0.0, (hrtime(true) - $start) / 1e9);
        }
        $begin = defined('LARAVEL_START') ? (float) LARAVEL_START : microtime(true);

        return max(0.0, microtime(true) - $begin);
    }
}
