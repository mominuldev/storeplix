<?php

declare(strict_types=1);

namespace App\Support\Observability\Providers;

use App\Support\Observability\Metrics\MetricsRegistry;
use Illuminate\Http\Client\Events\ConnectionFailed;
use Illuminate\Http\Client\Events\ResponseReceived;
use Throwable;

/**
 * PHASE-9A P9A-16 / P9A-17: passive provider health. Laravel HTTP client events are mapped to a provider by host
 * (ProviderHostMap); clients that are not Laravel's call `record()` (Anthropic SDK, the platform SMS gateway, mailer
 * events). Outcome: `ok` = HTTP < 500 except 429 (a 4xx is usually our or the merchant's input), `error` = 5xx or 429,
 * `timeout` = connect/read timeout or connection failure. Nothing about the merchant, the URL path or the body is kept.
 */
final class ProviderCallRecorder
{
    public function __construct(private readonly MetricsRegistry $metrics, private readonly ProviderHostMap $hosts) {}

    public static function outcomeForStatus(?int $status): string
    {
        if ($status === null) {
            return 'timeout';
        }

        return $status >= 500 || $status === 429 ? 'error' : 'ok';
    }

    /** Explicit recording. $started = hrtime(true) taken before the call. */
    public static function record(string $provider, string $outcome, ?int $started = null, ?float $seconds = null): void
    {
        try {
            $seconds ??= $started !== null ? max(0.0, (hrtime(true) - $started) / 1e9) : null;
            app(MetricsRegistry::class)->recordProvider($provider, $outcome, $seconds);
        } catch (Throwable) {
            // never fail the call being measured
        }
    }

    public function onResponse(ResponseReceived $event): void
    {
        $provider = $this->hosts->providerFor((string) $event->request->url());
        if ($provider === null) {
            return;
        }
        $seconds = null;
        try {
            $seconds = $event->response->transferStats?->getTransferTime();
        } catch (Throwable) {
        }
        $this->metrics->recordProvider($provider, self::outcomeForStatus($event->response->status()), $seconds !== null ? (float) $seconds : 0.0);
    }

    public function onConnectionFailed(ConnectionFailed $event): void
    {
        $provider = $this->hosts->providerFor((string) $event->request->url());
        if ($provider === null) {
            return;
        }
        $this->metrics->recordProvider($provider, 'timeout', null);
    }
}
