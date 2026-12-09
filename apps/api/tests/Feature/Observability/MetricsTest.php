<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Support\Observability\Keys;
use App\Support\Observability\Metrics\MetricsRegistry;
use App\Support\Observability\Metrics\MetricsRenderer;
use App\Support\Observability\Store\ObservabilityStore;
use App\Support\Observability\Store\RedisObservabilityStore;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Redis;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Symfony\Component\Finder\Finder;
use Tests\Support\ObservabilityFixtures;
use Tests\TestCase;
use Throwable;

/**
 * PHASE-9A §4.3, P9A-11 – P9A-13, S353: 404 without a configured token, 401 with a missing / wrong one; a
 * Prometheus-0.0.4-valid exposition (promtool-compatible line grammar, cumulative buckets); labels only from fixed
 * sets (static scan of the recording code + scan of the output); counters shared across two workers.
 */
#[Group('observability')]
#[Group('security')]
class MetricsTest extends TestCase
{
    use ObservabilityFixtures, RefreshDatabase;

    private const TOKEN = 'metrics-token-0123456789abcdef0123456789';

    private const ALLOWED_LABELS = ['route', 'method', 'status_class', 'le', 'queue', 'provider', 'outcome', 'component', 'kind', 'status', 'rule', 'version', 'release', 'reason', 'app', 'disposition']; // + PHASE-9C §2.3 replica fallback reason (fixed list); PHASE-9D §2.5 CSP app / disposition (fixed sets)

    private function scrape(?string $token = self::TOKEN): TestResponse
    {
        return $this->call('GET', '/api/v1/internal/metrics', [], [], [], $token === null ? [] : ['HTTP_AUTHORIZATION' => 'Bearer '.$token]);
    }

    public function test_empty_token_disables_the_route(): void
    {
        config(['observability.metrics_token' => '']);
        $this->scrape()->assertNotFound()->assertJsonPath('error.code', 'not_found');
        $this->scrape(null)->assertNotFound();
    }

    public function test_missing_or_wrong_token_is_401(): void
    {
        config(['observability.metrics_token' => self::TOKEN]);
        $this->scrape(null)->assertStatus(401)->assertJsonPath('error.code', 'unauthenticated');
        $this->scrape('wrong-token')->assertStatus(401);
        $this->scrape(self::TOKEN.'x')->assertStatus(401);
        $this->call('GET', '/api/v1/internal/metrics', ['token' => self::TOKEN])->assertStatus(401); // never from the query string
    }

    public function test_exposition_parses_and_carries_only_fixed_labels(): void
    {
        config(['observability.metrics_token' => self::TOKEN]);
        [$user, $tenant] = $this->merchant();
        $this->withHeaders($this->tenantHeaders($user, $tenant))->getJson('/api/v1/stores')->assertOk();
        $this->getJson('/api/v1/health')->assertOk();
        $this->getJson('/api/v1/nope')->assertNotFound();
        app(MetricsRegistry::class)->recordProvider('bkash', 'error', 1.2);
        app(MetricsRegistry::class)->recordFailedJob('notifications');
        $this->obsState()->beat();

        $response = $this->scrape()->assertOk();
        $this->assertStringStartsWith('text/plain; version=0.0.4', (string) $response->headers->get('Content-Type'));
        $body = (string) $response->getContent();

        $typed = [];
        $sampleNames = [];
        $labelNames = [];
        foreach (explode("\n", rtrim($body, "\n")) as $line) {
            if (preg_match('/^# HELP (storeplix_[a-z_]+) \S.*$/', $line) === 1) {
                continue;
            }
            if (preg_match('/^# TYPE (storeplix_[a-z_]+) (counter|gauge|histogram)$/', $line, $m) === 1) {
                $typed[$m[1]] = $m[2];

                continue;
            }
            $this->assertMatchesRegularExpression('/^(storeplix_[a-z_]+)(\{[a-z_]+="(?:[^"\\\\\n]|\\\\.)*"(?:,[a-z_]+="(?:[^"\\\\\n]|\\\\.)*")*\})? (-?[0-9]+(?:\.[0-9]+)?(?:e[+-]?[0-9]+)?|\+Inf|NaN)$/', $line);
            preg_match('/^(storeplix_[a-z_]+)/', $line, $n);
            $sampleNames[] = $n[1];
            preg_match_all('/([a-z_]+)="/', $line, $labels);
            array_push($labelNames, ...$labels[1]);
        }
        foreach (array_unique($sampleNames) as $name) {
            $base = preg_replace('/_(bucket|sum|count)$/', '', $name);
            $this->assertTrue(isset($typed[$name]) || (isset($typed[$base]) && $typed[$base] === 'histogram'), "{$name} has no TYPE");
        }
        $this->assertSame([], array_values(array_diff(array_unique($labelNames), self::ALLOWED_LABELS)), 'unexpected labels');
        foreach (['tenant', 'store', 'user', 'host', 'ip'] as $forbidden) {
            $this->assertDoesNotMatchRegularExpression('/[{,]'.$forbidden.'(_id)?="/', $body);
        }
        $this->assertStringNotContainsString($tenant->id, $body);
        $this->assertStringNotContainsString($user->id, $body);

        $this->assertStringContainsString('storeplix_http_requests_total{route="stores.index",method="GET",status_class="2xx"} 1', $body);
        $this->assertStringContainsString('storeplix_http_requests_total{route="unmatched",method="GET",status_class="4xx"} 1', $body);
        $this->assertStringContainsString('storeplix_provider_calls_total{provider="bkash",outcome="error"} 1', $body);
        $this->assertStringContainsString('storeplix_failed_jobs_total{queue="notifications"} 1', $body);
        $this->assertStringContainsString('storeplix_build_info{', $body);
        $this->assertStringContainsString('storeplix_scheduler_heartbeat_timestamp_seconds ', $body);
        $this->assertStringNotContainsString('route="internal.metrics"', $body, 'the scrape itself is not counted');

        // histogram buckets are cumulative and end at _count
        preg_match_all('/^storeplix_http_request_duration_seconds_bucket\{route="health",le="([^"]+)"\} (\d+)$/m', $body, $b);
        $this->assertCount(10, $b[1]);
        $counts = array_map('intval', $b[2]);
        $sorted = $counts;
        sort($sorted);
        $this->assertSame($sorted, $counts);
        $this->assertSame('+Inf', end($b[1]));
        $this->assertMatchesRegularExpression('/^storeplix_http_request_duration_seconds_count\{route="health"\} '.end($counts).'$/m', $body);
    }

    /** P9A-12 static check: every label key the recording code writes comes from the fixed set. */
    public function test_recording_code_uses_only_fixed_label_keys(): void
    {
        $keys = [];
        foreach ((new Finder)->files()->name('*.php')->in(base_path('app/Support/Observability/Metrics')) as $file) {
            preg_match_all("/self::labels\(\[([^\]]*)\]\)/", $file->getContents(), $calls);
            foreach ($calls[1] as $call) {
                preg_match_all("/'([a-z_]+)' =>/", $call, $k);
                array_push($keys, ...$k[1]);
            }
        }
        $this->assertNotEmpty($keys);
        $this->assertSame([], array_values(array_diff(array_unique($keys), self::ALLOWED_LABELS)));
        $this->assertSame('a_b_c', MetricsRegistry::label("a\"b\nc"));
    }

    public function test_counters_are_shared_across_two_workers(): void
    {
        $store = app(ObservabilityStore::class);
        $workerA = new MetricsRegistry($store);
        $workerB = new MetricsRegistry($store);
        $workerA->recordHttp('orders.index', 'GET', 200, 0.04);
        $workerB->recordHttp('orders.index', 'GET', 200, 0.3);
        $workerB->recordHttp('orders.index', 'GET', 503, 0.3);
        $hash = $store->hash(Keys::metric(MetricsRegistry::HTTP_REQUESTS));
        $this->assertSame('2', $hash['route=orders.index,method=GET,status_class=2xx']);
        $this->assertSame('1', $hash['route=orders.index,method=GET,status_class=5xx']);
        $body = app(MetricsRenderer::class)->render();
        $this->assertStringContainsString('storeplix_http_request_duration_seconds_count{route="orders.index"} 3', $body);
    }

    /** The production store: two separate registries (= php-fpm workers) add to one Redis hash. Skipped without Redis. */
    public function test_counters_are_shared_in_redis(): void
    {
        config(['database.redis.observability.database' => 14]);
        try {
            Redis::connection('observability')->ping();
        } catch (Throwable) {
            $this->markTestSkipped('No Redis reachable.');
        }
        $key = Keys::metric(MetricsRegistry::HTTP_REQUESTS);
        $redis = new RedisObservabilityStore('observability');
        $redis->forget($key, Keys::metric(MetricsRegistry::HTTP_DURATION));
        try {
            (new MetricsRegistry(new RedisObservabilityStore('observability')))->recordHttp('orders.index', 'GET', 200, 0.04);
            (new MetricsRegistry(new RedisObservabilityStore('observability')))->recordHttp('orders.index', 'GET', 200, 0.04);
            $this->assertSame('2', $redis->hash($key)['route=orders.index,method=GET,status_class=2xx'] ?? null);
        } finally {
            $redis->forget($key, Keys::metric(MetricsRegistry::HTTP_DURATION), Keys::httpWindow(now()));
        }
    }

    public function test_a_store_failure_never_fails_the_request(): void
    {
        $this->app->instance(ObservabilityStore::class, new class implements ObservabilityStore
        {
            public function increment(array $increments, array $ttls = []): void
            {
                throw new \RuntimeException('redis down');
            }

            public function incrementCapped(string $key, string $field, string $overflowField, int $maxFields, int $amount, int $ttl): string
            {
                throw new \RuntimeException('redis down');
            }

            public function hash(string $key): array
            {
                throw new \RuntimeException('redis down');
            }

            public function hashes(array $keys): array
            {
                throw new \RuntimeException('redis down');
            }

            public function putHash(string $key, array $fields, ?int $ttl = null): void
            {
                throw new \RuntimeException('redis down');
            }

            public function get(string $key): ?string
            {
                throw new \RuntimeException('redis down');
            }

            public function put(string $key, string $value, ?int $ttl = null): void
            {
                throw new \RuntimeException('redis down');
            }

            public function forget(string ...$keys): void {}

            public function ping(): float
            {
                throw new \RuntimeException('redis down');
            }

            public function memory(): array
            {
                return ['used' => null, 'max' => null];
            }
        });
        $this->app->forgetInstance(MetricsRegistry::class);
        $this->getJson('/api/v1/health')->assertOk();
        config(['observability.metrics_token' => self::TOKEN]);
        $this->scrape()->assertOk()->assertSee('storeplix_build_info', false);
    }
}
