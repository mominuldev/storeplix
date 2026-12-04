<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

use App\Support\Observability\Metrics\MetricsRegistry;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * PHASE-9D §2.5 (S391): one report body → counted groups + metrics. Never logs or stores the body, a URL, the host,
 * the IP or the user agent. Store failures are swallowed (the answer is 204 either way; no oracle).
 */
final class CspIntake
{
    public function __construct(private readonly CspCounter $counter, private readonly MetricsRegistry $metrics) {}

    public function ingest(string $app, string $body): void
    {
        $parsed = CspReportParser::parse($app, $body);
        foreach ($parsed['dropped'] as $reason => $n) {
            $this->metrics->recordCspDropped($reason, $n);
        }
        if ($parsed['violations'] === []) {
            return;
        }
        try {
            $this->counter->record($parsed['violations']);
        } catch (Throwable $e) {
            $this->metrics->recordCspDropped('store_failed', count($parsed['violations']));
            Log::warning('security.csp_report_store_failed', ['exception' => $e::class]);

            return;
        }
        $counts = [];
        foreach ($parsed['violations'] as $v) {
            $counts[$v->app.'|'.$v->disposition] = ($counts[$v->app.'|'.$v->disposition] ?? 0) + 1;
        }
        $this->metrics->recordCspReports($counts);
    }
}
