<?php

declare(strict_types=1);

namespace App\Domain\Observability\Fake;

use App\Domain\Observability\Health\Checks\InternalChecks;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Health\HealthState;
use App\Support\Observability\Keys;
use App\Support\Observability\Metrics\Histogram;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\File;
use RuntimeException;

/**
 * PHASE-9A P9A-32 (dev / Playwright only, refused in production): the `normal`, `degraded` and `outage` scenarios used
 * by `health:fake`. `degraded` = Pathao slow (p95 ≈ 4.2 s) and the `tracking` queue over its threshold; `outage` = bKash
 * failing (down), Steadfast slow, `notifications` over its threshold. The hold flag is a local file so the production
 * boot check is a cheap `file_exists`.
 */
final class FakeScenarios
{
    public const SCENARIOS = ['normal', 'degraded', 'outage'];

    public function __construct(private readonly ObservabilityStore $store) {}

    public static function holdPath(): string
    {
        return (string) (config('observability.fake_hold_path') ?: storage_path('framework/observability-fake-hold'));
    }

    public static function assertAllowed(): void
    {
        if (app()->environment('production')) {
            throw new RuntimeException('health:fake is not allowed in production.');
        }
    }

    public function held(): ?string
    {
        if (app()->environment('production') || ! File::exists(self::holdPath())) {
            return null;
        }
        $scenario = trim((string) File::get(self::holdPath()));

        return in_array($scenario, self::SCENARIOS, true) ? $scenario : null;
    }

    public function hold(string $scenario): void
    {
        self::assertAllowed();
        File::ensureDirectoryExists(dirname(self::holdPath()));
        File::put(self::holdPath(), $scenario);
    }

    public function release(): void
    {
        File::delete(self::holdPath());
    }

    /**
     * Calls per minute, error ratio, timeout ratio and typical latency (seconds) for a provider.
     *
     * @return array{calls: int, error: float, timeout: float, latency: float}
     */
    public static function providerProfile(string $scenario, string $provider): array
    {
        $base = [
            'steadfast' => [12, 0.4], 'pathao' => [14, 0.6], 'redx' => [6, 0.5], 'bkash' => [10, 0.8], 'sslcommerz' => [7, 0.7],
            'nagad' => [3, 0.9], 'sms' => [20, 1.1], 'email' => [9, 0.6], 'meta' => [25, 0.3], 'google_merchant' => [2, 0.9],
            'cloudflare' => [1, 0.4], 'anthropic' => [1, 9.0],
        ][$provider] ?? [3, 0.5];
        $profile = ['calls' => $base[0], 'error' => 0.005, 'timeout' => 0.0, 'latency' => $base[1]];
        if ($scenario === 'degraded' && $provider === 'pathao') {
            $profile['latency'] = 4.2;
            $profile['error'] = 0.03;
        }
        if ($scenario === 'outage' && $provider === 'bkash') {
            $profile['error'] = 0.55;
            $profile['timeout'] = 0.2;
            $profile['latency'] = 6.5;
        }
        if ($scenario === 'outage' && $provider === 'steadfast') {
            $profile['latency'] = 3.8;
        }

        return $profile;
    }

    /** @return array{status: string, reason: string|null, metrics: array<string, mixed>} */
    public function internalState(string $scenario, string $key): array
    {
        $now = CarbonImmutable::now();

        return match ($key) {
            'api' => InternalChecks::state('operational', null, ['p95_ms' => $scenario === 'outage' ? 380 : 142, 'error_rate_bp' => $scenario === 'outage' ? 40 : 6,
                'requests_per_min' => 310, 'requests_5m' => 1550, 'errors_5m' => $scenario === 'outage' ? 6 : 1, 'response_ms' => 18]),
            'storefront' => InternalChecks::state('operational', null, ['response_ms' => 96]),
            'merchant_dashboard' => InternalChecks::state('operational', null, ['response_ms' => 41]),
            'scheduler' => InternalChecks::state('operational', null, ['heartbeat_age_seconds' => 12, 'last_heartbeat_at' => $now->subSeconds(12)->toIso8601ZuluString()]),
            'postgres' => InternalChecks::state('operational', null, ['query_ms' => 3, 'connections_ratio' => 0.31]),
            'redis' => InternalChecks::state('operational', null, ['latency_ms' => 1, 'memory_ratio' => 0.42]),
            'gotenberg' => InternalChecks::state('operational', null, ['response_ms' => 120]),
            'object_storage' => InternalChecks::state('operational', null, ['response_ms' => 88]),
            default => InternalChecks::state('unknown', 'Not checked'),
        };
    }

    /** @return array{checked_at: string, queues: array<string, array{jobs: int, oldest_job_age_seconds: int|null, failed_jobs_24h: int}>} */
    public function queueSnapshot(string $scenario, CarbonImmutable $now): array
    {
        $queues = [];
        foreach (ComponentCatalog::QUEUES as $i => $name) {
            $jobs = [0, 2, 4, 0, 1, 0, 6, 0, 1, 0, 0, 0, 0, 0, 0][$i] ?? 0;
            $queues[$name] = ['jobs' => $jobs, 'oldest_job_age_seconds' => $jobs > 0 ? 3 + $i : null, 'failed_jobs_24h' => $name === 'webhooks-out' ? 2 : 0];
        }
        if ($scenario === 'degraded') {
            $queues['tracking'] = ['jobs' => 1840, 'oldest_job_age_seconds' => 342, 'failed_jobs_24h' => 0];
            $queues['notifications'] = ['jobs' => 64, 'oldest_job_age_seconds' => 196, 'failed_jobs_24h' => 1];
        }
        if ($scenario === 'outage') {
            $queues['notifications'] = ['jobs' => 920, 'oldest_job_age_seconds' => 611, 'failed_jobs_24h' => 14];
            $queues['webhooks'] = ['jobs' => 210, 'oldest_job_age_seconds' => 205, 'failed_jobs_24h' => 3];
        }

        return ['checked_at' => $now->toIso8601ZuluString(), 'queues' => $queues];
    }

    /** Writes this minute's provider windows (and an API window) for the scenario. */
    public function replayMinute(string $scenario, CarbonImmutable $minute): void
    {
        $ttl = (int) config('observability.window_ttl_seconds', 7200);
        $ops = [];
        $ttls = [];
        foreach (ComponentCatalog::providers() as $p) {
            $profile = self::providerProfile($scenario, $p);
            $key = Keys::providerWindow($p, $minute);
            $calls = $profile['calls'];
            $timeouts = (int) round($calls * $profile['timeout']);
            $errors = (int) round($calls * $profile['error']);
            $ok = max(0, $calls - $errors - $timeouts);
            $ops[] = [$key, 'n', $calls];
            $ops[] = [$key, 'ok', $ok];
            $ops[] = [$key, 'err', $errors];
            $ops[] = [$key, 'to', $timeouts];
            foreach (self::spread($calls - $timeouts, $profile['latency'], Histogram::PROVIDER_BUCKETS) as $le => $n) {
                $ops[] = [$key, 'b:'.$le, $n];
            }
            $ttls[$key] = $ttl;
        }
        $key = Keys::httpWindow($minute);
        $requests = 310;
        $ops[] = [$key, 'n', $requests];
        $ops[] = [$key, 'e', $scenario === 'outage' ? 2 : 0];
        foreach (self::spread($requests, $scenario === 'outage' ? 0.2 : 0.08, Histogram::HTTP_BUCKETS) as $le => $n) {
            $ops[] = [$key, 'b:'.$le, $n];
        }
        $ttls[$key] = $ttl;
        $this->store->increment($ops, $ttls);
    }

    /**
     * Spreads $n observations around a typical latency: 80 % in its bucket, 15 % one below, 5 % two above.
     *
     * @param  list<int|float>  $buckets
     * @return array<string, int>
     */
    public static function spread(int $n, float $typical, array $buckets): array
    {
        if ($n <= 0) {
            return [];
        }
        $idx = count($buckets);
        foreach ($buckets as $i => $le) {
            if ($typical <= $le) {
                $idx = $i;
                break;
            }
        }
        $label = fn (int $i) => $i >= count($buckets) ? '+Inf' : Histogram::le($buckets[$i]);
        $high = (int) floor($n * 0.05);
        $low = $idx > 0 ? (int) floor($n * 0.15) : 0;
        $out = [$label($idx) => $n - $high - $low];
        if ($low > 0) {
            $out[$label($idx - 1)] = $low;
        }
        if ($high > 0) {
            $out[$label(min(count($buckets), $idx + 2))] = ($out[$label(min(count($buckets), $idx + 2))] ?? 0) + $high;
        }

        return $out;
    }

    /** Scenario status of every tracked component (for the backfilled samples). @return array<string, array{status: string, p95: int|null, calls: int|null, errors: int|null}> */
    public function sampleProfile(string $scenario): array
    {
        $out = [];
        foreach (ComponentCatalog::tracked() as $key) {
            if (ComponentCatalog::isProvider($key)) {
                $p = self::providerProfile($scenario, $key);
                $calls = $p['calls'] * 5;
                $out[$key] = ['status' => 'operational', 'p95' => (int) round($p['latency'] * 1150), 'calls' => $calls,
                    'errors' => (int) round($calls * ($p['error'] + $p['timeout']))];
            } elseif (str_starts_with($key, 'queue:')) {
                $out[$key] = ['status' => 'operational', 'p95' => null, 'calls' => null, 'errors' => null];
            } else {
                $state = $this->internalState($scenario, $key);
                $ms = $state['metrics']['p95_ms'] ?? $state['metrics']['response_ms'] ?? $state['metrics']['query_ms'] ?? $state['metrics']['latency_ms'] ?? null;
                $out[$key] = ['status' => 'operational', 'p95' => is_numeric($ms) ? (int) $ms : null,
                    'calls' => $key === 'api' ? 1550 : null, 'errors' => $key === 'api' ? 1 : null];
            }
        }

        return $out;
    }

    public function state(): HealthState
    {
        return new HealthState($this->store);
    }
}
