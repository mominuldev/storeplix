<?php

namespace App\Domain\Shared\Http;

use App\Domain\Observability\Readiness\Readiness;
use Illuminate\Http\JsonResponse;

class HealthController
{
    /** Liveness (unchanged): no dependency is touched. */
    public function __invoke(): JsonResponse
    {
        return new JsonResponse([
            'data' => [
                'status' => 'ok',
                'version' => (string) config('storeplix.version'),
                'time' => now()->toIso8601ZuluString(),
            ],
        ]);
    }

    /**
     * PHASE-9A §4.2 readiness: 200 `{data: ReadinessStatus}` or 503 `not_ready` with `details.checks` (names, outcomes,
     * durations — never hosts, DSNs, driver names or exception text, S352). `Cache-Control: no-store`.
     */
    public function ready(Readiness $readiness): JsonResponse
    {
        $checks = $readiness->run();
        $headers = ['Cache-Control' => 'no-store'];
        if (! Readiness::ready($checks)) {
            return new JsonResponse(['error' => [
                'code' => 'not_ready',
                'message' => 'The service is not ready.',
                'details' => ['checks' => $checks],
            ]], 503, $headers);
        }

        return new JsonResponse(['data' => [
            'status' => 'ready',
            'version' => (string) config('storeplix.version'),
            'time' => now()->toIso8601ZuluString(),
            'checks' => $checks,
        ]], 200, $headers);
    }
}
