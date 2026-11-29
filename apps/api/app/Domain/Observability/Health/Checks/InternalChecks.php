<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health\Checks;

use App\Domain\Backups\BackupHealth;
use App\Domain\Observability\Health\ProviderStatus;
use App\Domain\Observability\Health\Windows;
use App\Domain\Observability\Readiness\Readiness;
use App\Domain\Tenancy\Support\PlatformDb;
use App\Support\Observability\Keys;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Throwable;

/**
 * PHASE-9A P9A-19 / P9A-22: the active internal checks `health:check` runs every minute. Each check is isolated (one
 * failure never stops the others) and returns `{status, reason, metrics}` with a FIXED reason string — never a host,
 * port, DSN, driver name or exception text (P9A-33, S359). Probe URLs come only from config; plain HTTP, 3 s timeout,
 * no redirects.
 */
class InternalChecks
{
    public function __construct(
        private readonly Windows $windows,
        private readonly RedisProbe $redis,
        private readonly ObservabilityStore $store,
    ) {}

    /** @return array{status: string, reason: string|null, metrics: array<string, mixed>} */
    public function run(string $component, ?CarbonImmutable $heartbeat = null): array
    {
        try {
            return match ($component) {
                'api' => $this->api(),
                'storefront' => $this->http('storefront', (string) config('observability.probes.storefront_url')),
                'merchant_dashboard' => $this->http('merchant_dashboard', (string) config('observability.probes.merchant_dashboard_url')),
                'scheduler' => $this->scheduler($heartbeat),
                'postgres' => $this->postgres(),
                'redis' => $this->redisCheck(),
                'gotenberg' => $this->gotenberg(),
                'object_storage' => $this->storage(),
                // PHASE-9B §5 (P9B-9, P9B-11): reported runs / drills / snapshots + the live WAL archiver read.
                'backups' => app(BackupHealth::class)->state(),
                default => self::state('unknown', 'Not checked'),
            };
        } catch (Throwable) {
            return self::state('down', 'Check failed');
        }
    }

    /** @return array{status: string, reason: string|null, metrics: array<string, mixed>} */
    public function api(): array
    {
        $c = (array) config('observability.components.api');
        $five = Windows::sum($this->windows->httpMinutes((int) ($c['degraded_5xx_window_minutes'] ?? 5)));
        $ten = Windows::sum($this->windows->httpMinutes((int) ($c['p95_window_minutes'] ?? 10)));
        $p95 = Windows::p95Http($ten);
        $metrics = [
            'p95_ms' => $p95,
            'error_rate_bp' => $five['n'] > 0 ? (int) round($five['e'] / $five['n'] * 10000) : null,
            'requests_per_min' => (int) round($five['n'] / max(1, (int) ($c['degraded_5xx_window_minutes'] ?? 5))),
            'requests_5m' => $five['n'],
            'errors_5m' => $five['e'],
        ];

        [$ok, $ms] = $this->probe((string) config('observability.probes.api_ready_url'));
        $metrics['response_ms'] = $ms;
        if (! $ok) {
            return self::state('down', 'Readiness failing', $metrics);
        }
        $ratio = $five['n'] > 0 ? $five['e'] / $five['n'] : 0.0;
        if ($five['n'] >= (int) ($c['down_min_requests'] ?? 20) && $ratio >= (float) ($c['down_5xx_ratio'] ?? 0.25)) {
            return self::state('down', '5xx '.ProviderStatus::pct($five['e'], $five['n']), $metrics);
        }
        if ($five['n'] >= (int) ($c['min_requests'] ?? 100) && $ratio > (float) ($c['degraded_5xx_ratio'] ?? 0.01)) {
            return self::state('degraded', '5xx '.ProviderStatus::pct($five['e'], $five['n']), $metrics);
        }
        if ($p95 !== null && $ten['n'] >= (int) ($c['min_requests'] ?? 100) && $p95 > (int) ($c['degraded_p95_ms'] ?? 500)) {
            return self::state('degraded', 'p95 '.ProviderStatus::seconds($p95), $metrics);
        }

        return self::state('operational', null, $metrics);
    }

    /** Storefront / merchant dashboard: down after 2 consecutive failed probes, degraded above 1,500 ms. */
    private function http(string $component, string $url): array
    {
        $c = (array) config("observability.components.{$component}");
        [$ok, $ms] = $this->probe($url);
        $failures = 0;
        try {
            $hash = $this->store->hash(Keys::PROBE_FAILURES);
            $failures = $ok ? 0 : ((int) ($hash[$component] ?? 0)) + 1;
            $this->store->putHash(Keys::PROBE_FAILURES, [$component => $failures] + $hash);
        } catch (Throwable) {
            $failures = $ok ? 0 : (int) ($c['down_failures'] ?? 2);
        }
        $metrics = ['response_ms' => $ms];
        if (! $ok) {
            return $failures >= (int) ($c['down_failures'] ?? 2)
                ? self::state('down', 'Not responding', $metrics)
                : self::state('degraded', 'Probe failed once', $metrics);
        }
        if ($ms > (int) ($c['degraded_ms'] ?? 1500)) {
            return self::state('degraded', 'Response '.ProviderStatus::seconds($ms), $metrics);
        }

        return self::state('operational', null, $metrics);
    }

    private function scheduler(?CarbonImmutable $heartbeat): array
    {
        $c = (array) config('observability.components.scheduler');
        if ($heartbeat === null) {
            return self::state('unknown', 'No heartbeat yet', ['heartbeat_age_seconds' => null]);
        }
        $age = max(0, CarbonImmutable::now()->getTimestamp() - $heartbeat->getTimestamp());
        $metrics = ['heartbeat_age_seconds' => $age, 'last_heartbeat_at' => $heartbeat->toIso8601ZuluString()];
        if ($age > (int) ($c['down_seconds'] ?? 180)) {
            return self::state('down', 'No heartbeat for '.self::ago($age), $metrics);
        }
        if ($age > (int) ($c['degraded_seconds'] ?? 90)) {
            return self::state('degraded', 'Heartbeat '.self::ago($age).' ago', $metrics);
        }

        return self::state('operational', null, $metrics);
    }

    private function postgres(): array
    {
        $c = (array) config('observability.components.postgres');
        $db = PlatformDb::connection();
        $start = hrtime(true);
        try {
            $db->selectOne('select 1 as ok');
        } catch (Throwable) {
            return self::state('down', 'Connection failed', ['query_ms' => null, 'connections_ratio' => null]);
        }
        $ms = (int) round((hrtime(true) - $start) / 1e6);
        $ratio = null;
        if ($db->getDriverName() === 'pgsql') {
            try {
                $row = $db->selectOne("select (select count(*) from pg_stat_activity)::float / current_setting('max_connections')::float as r");
                $ratio = $row !== null ? round((float) $row->r, 4) : null;
            } catch (Throwable) {
                $ratio = null;
            }
        }
        $metrics = ['query_ms' => $ms, 'connections_ratio' => $ratio];
        if ($ratio !== null && $ratio >= (float) ($c['degraded_connections_ratio'] ?? 0.8)) {
            return self::state('degraded', 'Connections '.(int) round($ratio * 100).' %', $metrics);
        }
        if ($ms > (int) ($c['degraded_ms'] ?? 200)) {
            return self::state('degraded', 'Query '.ProviderStatus::seconds($ms), $metrics);
        }

        return self::state('operational', null, $metrics);
    }

    private function redisCheck(): array
    {
        $c = (array) config('observability.components.redis');
        try {
            $ms = (int) round($this->redis->ping() * 1000);
        } catch (Throwable) {
            return self::state('down', 'Connection failed', ['latency_ms' => null, 'memory_ratio' => null]);
        }
        try {
            $ratio = $this->redis->memoryRatio();
        } catch (Throwable) {
            $ratio = null;
        }
        $metrics = ['latency_ms' => $ms, 'memory_ratio' => $ratio];
        if ($ratio !== null && $ratio >= (float) ($c['degraded_memory_ratio'] ?? 0.85)) {
            return self::state('degraded', 'Memory '.(int) round($ratio * 100).' %', $metrics);
        }
        if ($ms > (int) ($c['degraded_ms'] ?? 50)) {
            return self::state('degraded', 'Latency '.$ms.' ms', $metrics);
        }

        return self::state('operational', null, $metrics);
    }

    private function gotenberg(): array
    {
        [$ok, $ms] = $this->probe(rtrim((string) config('documents.gotenberg.url'), '/').'/health');
        $metrics = ['response_ms' => $ms];
        if (! $ok) {
            return self::state('down', 'Not responding', $metrics);
        }

        return $ms > (int) config('observability.components.gotenberg.degraded_ms', 2000)
            ? self::state('degraded', 'Response '.ProviderStatus::seconds($ms), $metrics)
            : self::state('operational', null, $metrics);
    }

    private function storage(): array
    {
        $disk = Storage::disk((string) config('storeplix.media_disk', 'public'));
        $path = 'platform/health/probe-'.Readiness::nodeId();
        $start = hrtime(true);
        try {
            $disk->put($path, 'ok');
            $read = $disk->get($path);
            $disk->delete($path);
        } catch (Throwable) {
            return self::state('down', 'Read/write failed', ['response_ms' => null]);
        }
        $ms = (int) round((hrtime(true) - $start) / 1e6);
        if ($read !== 'ok') {
            return self::state('down', 'Read/write failed', ['response_ms' => $ms]);
        }

        return $ms > (int) config('observability.components.object_storage.degraded_ms', 2000)
            ? self::state('degraded', 'Response '.ProviderStatus::seconds($ms), ['response_ms' => $ms])
            : self::state('operational', null, ['response_ms' => $ms]);
    }

    /**
     * GET with the internal-probe rules (S359): URL from config only, 3 s, no redirects, any 2xx/3xx = up.
     *
     * @return array{0: bool, 1: int|null} [ok, ms]
     */
    protected function probe(string $url): array
    {
        if ($url === '') {
            return [false, null];
        }
        $start = hrtime(true);
        try {
            $timeout = (int) config('observability.probes.timeout_seconds', 3);
            $response = Http::connectTimeout($timeout)->timeout($timeout)->withoutRedirecting()->get($url);
            $ok = $response->status() < 400;
        } catch (Throwable) {
            $ok = false;
        }

        return [$ok, (int) round((hrtime(true) - $start) / 1e6)];
    }

    /** @param array<string, mixed> $metrics @return array{status: string, reason: string|null, metrics: array<string, mixed>} */
    public static function state(string $status, ?string $reason, array $metrics = []): array
    {
        return ['status' => $status, 'reason' => $reason, 'metrics' => $metrics];
    }

    private static function ago(int $seconds): string
    {
        return $seconds >= 120 ? intdiv($seconds, 60).' min' : $seconds.' s';
    }
}
