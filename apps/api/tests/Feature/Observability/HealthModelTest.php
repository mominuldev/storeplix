<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Observability\Health\Checks\InternalChecks;
use App\Domain\Observability\Health\Checks\RedisProbe;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Health\HealthReporter;
use App\Domain\Observability\Health\HealthState;
use App\Domain\Observability\Health\Models\HealthSample;
use App\Domain\Observability\Health\Rollup;
use App\Domain\Observability\Health\SampleStats;
use App\Domain\Observability\ObservabilityDb;
use App\Support\Observability\Metrics\MetricsRegistry;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9A §5, P9A-19 – P9A-22: internal checks with fakes, `health:check`, the rollup rules (status, backfill,
 * idempotent upsert), uptime and sparkline maths, summary stale / unknown and the Redis-down fallback, overview shape.
 */
#[Group('observability')]
class HealthModelTest extends TestCase
{
    use ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Storage::fake('public');
        $this->app->instance(RedisProbe::class, new FakeRedisProbe);
        config([
            'observability.probes.api_ready_url' => 'http://nginx.internal:8000/api/v1/health/ready',
            'observability.probes.storefront_url' => 'http://storefront.internal:3010/api/health',
            'observability.probes.merchant_dashboard_url' => 'http://merchant.internal:5183/',
        ]);
    }

    private function checks(): InternalChecks
    {
        return app(InternalChecks::class);
    }

    public function test_internal_checks_with_fakes(): void
    {
        Http::fake([
            'nginx.internal:8000/*' => Http::response(['data' => ['status' => 'ready']]),
            'storefront.internal:3010/*' => Http::response(['data' => ['status' => 'ok']]),
            'merchant.internal:5183/*' => Http::response('down', 502),
        ]);
        $this->assertSame('operational', $this->checks()->run('api')['status']);
        $this->assertSame('operational', $this->checks()->run('storefront')['status']);
        $this->assertSame(['degraded', 'Probe failed once'], array_values(array_slice($this->checks()->run('merchant_dashboard'), 0, 2)));
        $this->assertSame(['down', 'Not responding'], array_values(array_slice($this->checks()->run('merchant_dashboard'), 0, 2)), 'down after 2 consecutive failures');
        $this->assertSame('operational', $this->checks()->run('postgres')['status']);
        $this->assertSame('operational', $this->checks()->run('object_storage')['status']);
        $this->assertSame('operational', $this->checks()->run('redis')['status']);

        $this->assertSame('unknown', $this->checks()->run('scheduler', null)['status']);
        $this->assertSame('operational', $this->checks()->run('scheduler', CarbonImmutable::now()->subSeconds(30))['status']);
        $this->assertSame('degraded', $this->checks()->run('scheduler', CarbonImmutable::now()->subSeconds(120))['status']);
        $this->assertSame('down', $this->checks()->run('scheduler', CarbonImmutable::now()->subSeconds(200))['status']);

        FakeRedisProbe::$memory = 0.9;
        $this->assertSame(['degraded', 'Memory 90 %'], array_values(array_slice($this->checks()->run('redis'), 0, 2)));
        FakeRedisProbe::$fail = true;
        $this->assertSame(['down', 'Connection failed'], array_values(array_slice($this->checks()->run('redis'), 0, 2)));
    }

    public function test_api_status_from_windows_and_readiness(): void
    {
        Http::fake(['nginx.internal:8000/*' => Http::sequence()->push([], 200)->push([], 200)->push([], 200)->push([], 503)]);
        $registry = app(MetricsRegistry::class);
        for ($i = 0; $i < 120; $i++) {
            $registry->recordHttp('orders.index', 'GET', $i < 3 ? 500 : 200, 0.05);
        }
        $api = $this->checks()->run('api');
        $this->assertSame('degraded', $api['status']); // 2.5 % 5xx of ≥ 100
        $this->assertSame(250, $api['metrics']['error_rate_bp']);
        for ($i = 0; $i < 40; $i++) {
            $registry->recordHttp('orders.index', 'GET', 500, 0.05);
        }
        $this->assertSame('down', $this->checks()->run('api')['status']); // ≥ 25 % of ≥ 20
        for ($i = 0; $i < 400; $i++) {
            $registry->recordHttp('orders.index', 'GET', 200, 2.0);
        }
        $this->assertSame(['degraded'], [$this->checks()->run('api')['status']]);
        $this->assertSame(['down', 'Readiness failing'], array_values(array_slice($this->checks()->run('api'), 0, 2)));
    }

    public function test_internal_failures_never_surface_exception_text(): void
    {
        Http::fake(['*' => fn () => throw new RuntimeException('cURL error 7: Failed to connect to storefront.internal port 3010')]);
        foreach (['api', 'storefront', 'merchant_dashboard'] as $c) {
            $state = $this->checks()->run($c);
            $this->assertStringNotContainsString('storefront.internal', json_encode($state) ?: '');
            $this->assertStringNotContainsString('cURL', json_encode($state) ?: '');
        }
    }

    public function test_health_check_command_writes_the_state(): void
    {
        Http::fake(['*' => Http::response(['ok' => true])]);
        $this->obsState()->beat();
        $this->artisan('health:check')->assertSuccessful();
        $current = $this->obsState()->current();
        $this->assertCount(count(ComponentCatalog::tracked()), $current);
        $this->assertArrayNotHasKey('gotenberg', $current, 'gotenberg only with the gotenberg PDF driver');
        $this->assertSame('operational', $current['scheduler']['status']);
        $this->assertSame('unknown', $current['bkash']['status']);
        $this->assertSame('operational', $current['queue:default']['status']);
        $this->assertNotNull($this->obsState()->checkedAt());
        $this->assertNotNull($this->obsState()->queues());
    }

    /** @param array<string, string> $statuses component → status */
    private function minute(CarbonImmutable $at, array $statuses): void
    {
        $states = [];
        foreach ($statuses as $c => $s) {
            $states[$c] = ['status' => $s, 'reason' => null, 'metrics' => ['response_ms' => 100]];
        }
        $this->obsState()->write($states, $at);
    }

    public function test_rollup_status_rules_backfill_and_idempotent_upsert(): void
    {
        $now = CarbonImmutable::parse('2026-11-28 10:07:30', 'UTC');
        CarbonImmutable::setTestNow($now);
        $bucket = CarbonImmutable::parse('2026-11-28 10:00:00', 'UTC');
        $old = CarbonImmutable::parse('2026-11-28 09:30:00', 'UTC');
        $pattern = [
            'api' => ['down', 'down', 'down', 'operational', 'operational'],
            'redis' => ['down', 'down', 'operational', 'operational', 'degraded'],
            'postgres' => ['operational', 'operational', 'operational', 'operational', 'operational'],
        ];
        for ($i = 0; $i < 5; $i++) {
            $this->minute($bucket->addMinutes($i), array_map(fn ($p) => $p[$i], $pattern));
            $this->minute($old->addMinutes($i), ['postgres' => 'degraded']);
        }
        $registry = app(MetricsRegistry::class);
        for ($i = 0; $i < 10; $i++) {
            $registry->recordProvider('bkash', $i < 2 ? 'error' : 'ok', 0.3, $bucket->addMinutes(1));
        }
        $this->minute($bucket->addMinutes(2), array_map(fn ($p) => $p[2], $pattern) + ['bkash' => 'operational']);

        $written = app(Rollup::class)->run($now);
        $this->assertSame(2, $written, 'the latest bucket and the backfilled 09:30 bucket');
        $sample = fn (string $c, CarbonImmutable $b) => ObservabilityDb::query(HealthSample::class)->where('component', $c)->where('bucket_start', $b)->first();
        $this->assertSame('down', $sample('api', $bucket)->status);
        $this->assertSame('degraded', $sample('redis', $bucket)->status);
        $this->assertSame(['operational', 5, 5], [$sample('postgres', $bucket)->status, $sample('postgres', $bucket)->observations, $sample('postgres', $bucket)->up_observations]);
        $this->assertSame('unknown', $sample('storefront', $bucket)->status);
        $this->assertSame('degraded', $sample('postgres', $old)->status);
        $this->assertSame([10, 2], [$sample('bkash', $bucket)->calls, $sample('bkash', $bucket)->errors]);
        $this->assertSame(['down', 5, 2], [$sample('api', $bucket)->status, $sample('api', $bucket)->observations, $sample('api', $bucket)->up_observations]);

        $count = ObservabilityDb::query(HealthSample::class)->count();
        app(Rollup::class)->run($now);
        app(Rollup::class)->run($now);
        $this->assertSame($count, ObservabilityDb::query(HealthSample::class)->count(), 'idempotent');
        CarbonImmutable::setTestNow();
    }

    private function sample(string $component, CarbonImmutable $bucket, string $status, ?int $p95 = null): void
    {
        ObservabilityDb::connection()->table('health_samples')->insert([
            'id' => strtolower((string) Str::ulid()), 'component' => $component, 'bucket_start' => $bucket, 'status' => $status,
            'observations' => 5, 'up_observations' => 5, 'p95_ms' => $p95, 'metrics' => '{}', 'created_at' => now(),
        ]);
    }

    public function test_uptime_and_sparkline_maths(): void
    {
        $to = CarbonImmutable::parse('2026-11-28 12:00:00', 'UTC');
        $from = $to->subDay();
        // 10 samples: 7 operational, 1 degraded, 1 down, 1 unknown → uptime 8 / 9 known
        foreach (['operational', 'operational', 'operational', 'operational', 'operational', 'operational', 'operational', 'degraded', 'down', 'unknown'] as $i => $s) {
            $this->sample('pathao', $from->addMinutes(5 * $i), $s, 100 * ($i + 1));
        }
        $this->sample('pathao', $from->subMinutes(5), 'down'); // outside the range
        $stats = app(SampleStats::class);
        $this->assertSame(88.9, $stats->uptime(['pathao', 'redx'], $from, $to)['pathao']);
        $this->assertNull($stats->uptime(['pathao', 'redx'], $from, $to)['redx']);

        $spark = $stats->sparklines(['pathao'], $from, $to)['pathao'];
        $this->assertCount(24, $spark);
        $this->assertSame('down', $spark[0]['status'], 'worst status of the first hour');
        $this->assertSame(550, $spark[0]['value'], 'mean p95 of the slice (100…1000)');
        $this->assertSame(['unknown', null], [$spark[5]['status'], $spark[5]['value']]);
        $this->assertSame($from->toIso8601ZuluString(), $spark[0]['at']);

        foreach (['api', 'storefront', 'postgres', 'redis'] as $c) {
            $this->sample($c, $from, 'operational');
            $this->sample($c, $from->addMinutes(5), $c === 'redis' ? 'down' : 'degraded');
        }
        $this->assertSame(50.0, $stats->platformUptime($from, $to));
    }

    public function test_summary_is_unknown_when_stale_and_falls_back_to_samples_without_redis(): void
    {
        $this->obsState()->write(['api' => ['status' => 'degraded', 'reason' => 'p95 2.4 s', 'metrics' => []]], CarbonImmutable::now()->subMinutes(4));
        $summary = app(HealthReporter::class)->summary();
        $this->assertTrue($summary['stale']);
        $this->assertSame('unknown', $summary['overall_status']);

        $this->obsState()->write(['api' => ['status' => 'degraded', 'reason' => 'p95 2.4 s', 'metrics' => []], 'pathao' => ['status' => 'down', 'reason' => 'Errors on 80 % of calls', 'metrics' => []]], CarbonImmutable::now());
        $summary = app(HealthReporter::class)->summary();
        $this->assertFalse($summary['stale']);
        $this->assertSame('down', $summary['overall_status']);
        $this->assertSame(['pathao', 'api'], array_column($summary['worst'], 'key'));
        $this->assertSame(['pathao', 'api'], array_slice(array_column($summary['highlights'], 'key'), 0, 2));
        $this->assertSame(1, $summary['counts']['down']);

        $this->sample('postgres', Rollup::bucketStart(CarbonImmutable::now())->subMinutes(5), 'operational');
        $this->app->instance(ObservabilityStore::class, new BrokenStore);
        $this->app->forgetInstance(HealthState::class);
        $this->app->forgetInstance(HealthReporter::class);
        $summary = app(HealthReporter::class)->summary();
        $this->assertTrue($summary['stale']);
        $this->assertSame('unknown', $summary['overall_status']);
        $redis = collect($summary['highlights'])->firstWhere('key', 'redis') ?? collect($summary['worst'])->firstWhere('key', 'redis');
        $this->assertSame('down', $redis['status']);
    }

    public function test_overview_shape_per_range(): void
    {
        $staff = $this->staffUser(PlatformRole::ReadOnly);
        Http::fake(['*' => Http::response(['ok' => true])]);
        $this->obsState()->beat();
        $this->artisan('health:check')->assertSuccessful();
        foreach (['24h', '7d', '30d'] as $range) {
            $this->asAdminSurface()->withHeaders($this->adminHeaders($staff))->getJson('/api/v1/admin/health?range='.$range)->assertOk()
                ->assertJsonPath('data.range', $range)
                ->assertJsonCount(4, 'data.groups')
                ->assertJsonCount(15, 'data.queues.queues')
                ->assertJsonCount(12, 'data.alert_rules') // 7 (9a) + 3 backup rules (9b, no_data while not monitored) + 2 audit chain rules (9d-B)
                ->assertJsonPath('data.groups.0.key', 'platform')
                ->assertJsonPath('data.groups.1.components.1.key', 'pathao')
                ->assertJsonCount(24, 'data.groups.0.components.0.sparkline')
                ->assertJsonStructure(['data' => [
                    'summary' => ['overall_status', 'counts' => ['operational', 'degraded', 'down', 'unknown'], 'worst', 'open_incidents_count', 'linked_incident_id', 'checked_at', 'stale', 'highlights'],
                    'groups' => [['key', 'name', 'components' => [['key', 'name', 'group', 'kind', 'subtitle', 'status', 'status_reason', 'uptime_percent', 'sparkline', 'metrics' => [['key', 'label', 'value', 'unit', 'tone']], 'last_checked_at', 'open_incident_id', 'merchants_connected']]]],
                    'queues' => ['threshold_seconds', 'warn_seconds', 'over_threshold_count', 'failed_jobs_24h', 'checked_at', 'queues' => [['name', 'description', 'jobs', 'oldest_job_age_seconds', 'state', 'failed_jobs_24h']]],
                    'alert_rules' => [['key', 'name', 'condition', 'state', 'firing_components', 'since']],
                    'recent_incidents', 'incident_stats' => ['incidents_7d', 'mean_time_to_resolve_seconds_7d', 'platform_uptime_percent_30d'],
                    'links' => ['sentry_url', 'grafana_url'],
                ]]);
        }
        $this->asAdminSurface()->withHeaders($this->adminHeaders($staff))->getJson('/api/v1/admin/health?range=1y')->assertStatus(422);
        $body = (string) $this->asAdminSurface()->withHeaders($this->adminHeaders($staff))->getJson('/api/v1/admin/health')->getContent();
        foreach (['nginx.internal', 'storefront.internal', 'merchant.internal', 'sqlite'] as $leak) {
            $this->assertStringNotContainsString($leak, $body);
        }
    }
}

class FakeRedisProbe extends RedisProbe
{
    public static bool $fail = false;

    public static ?float $memory = 0.4;

    public function __construct()
    {
        self::$fail = false;
        self::$memory = 0.4;
    }

    public function ping(): float
    {
        if (self::$fail) {
            throw new RuntimeException('Connection refused redis:6379');
        }

        return 0.001;
    }

    public function memoryRatio(): ?float
    {
        return self::$memory;
    }
}

class BrokenStore implements ObservabilityStore
{
    public function increment(array $increments, array $ttls = []): void
    {
        throw new RuntimeException('down');
    }

    public function incrementCapped(string $key, string $field, string $overflowField, int $maxFields, int $amount, int $ttl): string
    {
        throw new RuntimeException('down');
    }

    public function hash(string $key): array
    {
        throw new RuntimeException('down');
    }

    public function hashes(array $keys): array
    {
        throw new RuntimeException('down');
    }

    public function putHash(string $key, array $fields, ?int $ttl = null): void
    {
        throw new RuntimeException('down');
    }

    public function get(string $key): ?string
    {
        throw new RuntimeException('down');
    }

    public function put(string $key, string $value, ?int $ttl = null): void
    {
        throw new RuntimeException('down');
    }

    public function forget(string ...$keys): void
    {
        throw new RuntimeException('down');
    }

    public function ping(): float
    {
        throw new RuntimeException('down');
    }

    public function memory(): array
    {
        throw new RuntimeException('down');
    }
}
