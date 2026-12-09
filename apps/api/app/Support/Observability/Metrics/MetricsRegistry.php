<?php

declare(strict_types=1);

namespace App\Support\Observability\Metrics;

use App\Domain\Security\Csp\CspCatalog;
use App\Domain\Tenancy\Support\ReplicaDb;
use App\Support\Observability\Keys;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * PHASE-9A P9A-11 / §4.3: cumulative counters and histograms in the shared store, plus the global per-minute windows
 * the in-app rules read (`obs:http:{minute}`, `obs:prov:{provider}:{minute}`, TTL 2 h). One pipelined round trip per
 * recording; a store failure is swallowed and logged at most once per minute per process (never fails a request).
 * Labels only from fixed sets (P9A-12): route name, method, status class, queue, provider, outcome.
 */
final class MetricsRegistry
{
    public const HTTP_REQUESTS = 'http_requests_total';

    public const HTTP_DURATION = 'http_request_duration_seconds';

    public const FAILED_JOBS = 'failed_jobs_total';

    public const PROVIDER_CALLS = 'provider_calls_total';

    public const PROVIDER_DURATION = 'provider_call_duration_seconds';

    /** PHASE-9C §2.3: reads sent to the primary although a replica is configured, by reason (ReplicaDb::REASONS). */
    public const REPLICA_FALLBACKS = 'db_replica_fallbacks_total';

    /** PHASE-9D §2.5: CSP reports counted, by app and disposition (fixed sets). */
    public const CSP_REPORTS = 'csp_reports_total';

    /** PHASE-9D §2.5: CSP reports not counted, by reason (CspCatalog::DROP_REASONS). */
    public const CSP_REPORTS_DROPPED = 'csp_reports_dropped_total';

    public const OUTCOMES = ['ok', 'error', 'timeout'];

    private const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

    private static ?int $lastFailureLog = null;

    public function __construct(private readonly ObservabilityStore $store) {}

    public function recordHttp(string $route, string $method, int $status, float $seconds, ?CarbonImmutable $at = null): void
    {
        $route = self::label($route);
        $method = in_array(strtoupper($method), self::METHODS, true) ? strtoupper($method) : 'OTHER';
        $class = intdiv(max(100, min(599, $status)), 100).'xx';
        $le = Histogram::bucketFor($seconds, Histogram::HTTP_BUCKETS);
        $window = Keys::httpWindow($at ?? CarbonImmutable::now());
        $ttl = (int) config('observability.window_ttl_seconds', 7200);

        $this->write([
            [Keys::metric(self::HTTP_REQUESTS), self::labels(['route' => $route, 'method' => $method, 'status_class' => $class]), 1],
            [Keys::metric(self::HTTP_DURATION), self::labels(['route' => $route]).'|le='.$le, 1],
            [Keys::metric(self::HTTP_DURATION), self::labels(['route' => $route]).'|sum', round($seconds, 6)],
            [Keys::metric(self::HTTP_DURATION), self::labels(['route' => $route]).'|count', 1],
            [$window, 'n', 1],
            [$window, 'e', $status >= 500 ? 1 : 0],
            [$window, 'b:'.$le, 1],
        ], [$window => $ttl]);
    }

    /** P9A-16 / P9A-17: one outbound call to a known provider. $seconds null = unknown latency (connection failure). */
    public function recordProvider(string $provider, string $outcome, ?float $seconds, ?CarbonImmutable $at = null): void
    {
        $provider = self::label($provider);
        $outcome = in_array($outcome, self::OUTCOMES, true) ? $outcome : 'error';
        $window = Keys::providerWindow($provider, $at ?? CarbonImmutable::now());
        $ttl = (int) config('observability.window_ttl_seconds', 7200);
        $ops = [
            [Keys::metric(self::PROVIDER_CALLS), self::labels(['provider' => $provider, 'outcome' => $outcome]), 1],
            [$window, 'n', 1],
            [$window, $outcome === 'ok' ? 'ok' : ($outcome === 'timeout' ? 'to' : 'err'), 1],
        ];
        if ($seconds !== null) {
            $le = Histogram::bucketFor($seconds, Histogram::PROVIDER_BUCKETS);
            $ops[] = [Keys::metric(self::PROVIDER_DURATION), self::labels(['provider' => $provider]).'|le='.$le, 1];
            $ops[] = [Keys::metric(self::PROVIDER_DURATION), self::labels(['provider' => $provider]).'|sum', round($seconds, 6)];
            $ops[] = [Keys::metric(self::PROVIDER_DURATION), self::labels(['provider' => $provider]).'|count', 1];
            $ops[] = [$window, 'b:'.$le, 1];
        }
        $this->write($ops, [$window => $ttl]);
    }

    public function recordFailedJob(string $queue): void
    {
        $this->write([[Keys::metric(self::FAILED_JOBS), self::labels(['queue' => self::label($queue)]), 1]]);
    }

    /** PHASE-9C §2.3: one replica read that went to the primary; reason from a fixed list (anything else = `other`). */
    public function recordReplicaFallback(string $reason): void
    {
        $reason = in_array($reason, ReplicaDb::REASONS, true) ? $reason : 'other';
        $this->write([[Keys::metric(self::REPLICA_FALLBACKS), self::labels(['reason' => $reason]), 1]]);
    }

    /** PHASE-9D §2.5: @param array<string, int> $counts "app|disposition" → reports counted */
    public function recordCspReports(array $counts): void
    {
        $ops = [];
        foreach ($counts as $key => $n) {
            [$app, $disposition] = array_pad(explode('|', (string) $key, 2), 2, '');
            if (in_array($app, CspCatalog::APPS, true) && in_array($disposition, CspCatalog::DISPOSITIONS, true) && $n > 0) {
                $ops[] = [Keys::metric(self::CSP_REPORTS), self::labels(['app' => $app, 'disposition' => $disposition]), $n];
            }
        }
        if ($ops !== []) {
            $this->write($ops);
        }
    }

    public function recordCspDropped(string $reason, int $n = 1): void
    {
        $reason = in_array($reason, CspCatalog::DROP_REASONS, true) ? $reason : 'unparseable';
        if ($n > 0) {
            $this->write([[Keys::metric(self::CSP_REPORTS_DROPPED), self::labels(['reason' => $reason]), $n]]);
        }
    }

    /** @param array<string, string> $labels */
    public static function labels(array $labels): string
    {
        $parts = [];
        foreach ($labels as $k => $v) {
            $parts[] = $k.'='.self::label($v);
        }

        return implode(',', $parts);
    }

    /** Label values from code only; anything unexpected is folded into a safe charset (no quotes, commas, newlines). */
    public static function label(string $value): string
    {
        $clean = (string) preg_replace('/[^A-Za-z0-9_.:\/-]/', '_', $value);

        return substr($clean === '' ? 'unknown' : $clean, 0, 120);
    }

    /**
     * @param  list<array{0: string, 1: string, 2: int|float}>  $ops
     * @param  array<string, int>  $ttls
     */
    private function write(array $ops, array $ttls = []): void
    {
        try {
            $this->store->increment($ops, $ttls);
        } catch (Throwable $e) {
            $now = time();
            if (self::$lastFailureLog === null || $now - self::$lastFailureLog >= 60) {
                self::$lastFailureLog = $now;
                Log::warning('observability.metrics_store_failed', ['exception' => $e::class]);
            }
        }
    }
}
