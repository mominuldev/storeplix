<?php

declare(strict_types=1);

namespace App\Domain\Observability\Http;

use App\Domain\Shared\Http\ApiException;
use App\Support\Observability\Metrics\MetricsRenderer;
use Illuminate\Http\Request;
use Illuminate\Http\Response;

/**
 * PHASE-9A §4.3 / P9A-13 / S353 `GET /api/v1/internal/metrics`: bearer METRICS_TOKEN (constant-time compare); an empty
 * token disables the route (404). Served only on the internal Nginx listener (the public one answers 404 for
 * /api/v1/internal/*). Prometheus text, not the JSON envelope.
 */
final class MetricsController
{
    public function __invoke(Request $request, MetricsRenderer $renderer): Response
    {
        $token = (string) config('observability.metrics_token', '');
        if ($token === '') {
            throw new ApiException(404, 'not_found', 'Resource not found.');
        }
        $given = (string) $request->bearerToken();
        if ($given === '' || ! hash_equals($token, $given)) {
            throw new ApiException(401, 'unauthenticated', 'Unauthenticated.');
        }

        return new Response($renderer->render(), 200, [
            'Content-Type' => 'text/plain; version=0.0.4; charset=utf-8',
            'Cache-Control' => 'no-store',
        ]);
    }
}
