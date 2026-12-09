<?php

declare(strict_types=1);

namespace App\Domain\Security\Http;

use App\Domain\Security\Csp\CspCatalog;
use App\Domain\Security\Csp\CspIntake;
use App\Domain\Shared\Http\ApiException;
use App\Support\Observability\Metrics\MetricsRegistry;
use Illuminate\Http\Request;
use Illuminate\Http\Response;

/**
 * PHASE-9D §2.5 / §5.1 (S391): CSP violation report intake.
 * - `POST /csp-reports?app=merchant|admin` — public (no auth, no tenant, no session / CSRF), same-origin from the SPAs;
 * - `POST /storefront/csp-reports` — storefront key + validated X-Storefront-Host (never stored), app = storefront.
 * Always 204 for anything parseable or not (no oracle), 413 over 16 KB, 429 from limiter `csp-reports`. The body is
 * read with a cap and never logged; the content type is not trusted (both formats are JSON).
 */
final class CspReportController
{
    public function __construct(private readonly CspIntake $intake, private readonly MetricsRegistry $metrics) {}

    public function spa(Request $request): Response
    {
        $app = $request->query('app');
        $body = $this->body($request);
        if (! is_string($app) || ! in_array($app, CspCatalog::PUBLIC_APPS, true)) {
            $this->metrics->recordCspDropped('invalid_app');

            return response()->noContent();
        }
        $this->intake->ingest($app, $body);

        return response()->noContent();
    }

    public function storefront(Request $request): Response
    {
        $this->intake->ingest('storefront', $this->body($request));

        return response()->noContent();
    }

    private function body(Request $request): string
    {
        $max = (int) config('security.csp.body_max_bytes', 16384);
        $length = $request->headers->get('Content-Length');
        if (is_numeric($length) && (int) $length > $max) {
            $this->tooLarge();
        }
        $stream = $request->getContent(true);
        $body = '';
        while (is_resource($stream) && ! feof($stream) && strlen($body) <= $max) {
            $chunk = fread($stream, $max + 1 - strlen($body));
            if ($chunk === false || $chunk === '') {
                break;
            }
            $body .= $chunk;
        }
        if (strlen($body) > $max) {
            $this->tooLarge();
        }

        return $body;
    }

    private function tooLarge(): never
    {
        $this->metrics->recordCspDropped('too_large');

        throw new ApiException(413, 'payload_too_large', 'The report is larger than 16 KB.');
    }
}
