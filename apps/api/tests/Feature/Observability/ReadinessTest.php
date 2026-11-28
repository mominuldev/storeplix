<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use Illuminate\Contracts\Filesystem\Filesystem;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Facades\Storage;
use Illuminate\Testing\TestResponse;
use Mockery;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Tests\TestCase;

/**
 * PHASE-9A §4.2, P9A-10, P9A-33, S352: readiness 200 / 503 `not_ready` with names, outcomes and durations only — no
 * host, port, DSN, driver name or exception text; Gotenberg skipped unless it is the PDF driver; limiter 120/min/IP.
 */
#[Group('observability')]
#[Group('security')]
class ReadinessTest extends TestCase
{
    use RefreshDatabase;

    private const LEAKS = ['127.0.0.1', 'localhost', ':6379', ':3000', 'gotenberg:', 'sqlite', 'SQLSTATE', 'Exception', 'refused', 'phpredis', 'no such table'];

    private function assertNoLeaks(TestResponse $response): void
    {
        foreach (self::LEAKS as $leak) {
            $this->assertStringNotContainsStringIgnoringCase($leak, (string) $response->getContent(), $leak);
        }
    }

    /** @return array<string, string> */
    private function statuses(TestResponse $response, string $path): array
    {
        return collect((array) $response->json($path))->mapWithKeys(fn (array $c) => [$c['name'] => $c['status']])->all();
    }

    public function test_ready_when_every_check_passes(): void
    {
        $response = $this->getJson('/api/v1/health/ready')->assertOk()
            ->assertJsonPath('data.status', 'ready')
            ->assertJsonStructure(['data' => ['status', 'version', 'time', 'checks' => [['name', 'status', 'duration_ms']]]]);
        $this->assertSame(['database' => 'ok', 'redis' => 'skipped', 'queue' => 'ok', 'storage' => 'ok', 'gotenberg' => 'skipped'], $this->statuses($response, 'data.checks'));
        $this->assertStringContainsString('no-store', (string) $response->headers->get('Cache-Control'));
        $this->assertTrue(DB::table('health_probes')->exists(), 'the database check upserts its probe row');
        foreach ((array) $response->json('data.checks') as $check) {
            $this->assertSame(['name', 'status', 'duration_ms'], array_keys($check));
        }
        $this->assertNoLeaks($response);
    }

    public function test_database_failure_is_503_without_details(): void
    {
        $schema = Schema::connection($this->rlsActive() ? (string) config('tenancy.owner_connection') : null);
        $schema->rename('health_probes', 'health_probes_off');
        try {
            $response = $this->getJson('/api/v1/health/ready')->assertStatus(503)->assertJsonPath('error.code', 'not_ready');
        } finally {
            $schema->rename('health_probes_off', 'health_probes');
        }
        $this->assertSame('fail', $this->statuses($response, 'error.details.checks')['database']);
        $this->assertNoLeaks($response);
    }

    public function test_redis_and_queue_failures_are_503_without_hosts(): void
    {
        config([
            'database.redis.default.port' => 1, 'database.redis.default.host' => '127.0.0.1', 'database.redis.default.timeout' => 0.2,
            'database.redis.cache.port' => 1, 'database.redis.cache.timeout' => 0.2,
            'cache.stores.redis-probe' => ['driver' => 'redis', 'connection' => 'cache'],
            'queue.default' => 'redis',
        ]);
        config(['cache.default' => 'redis-probe']);
        $response = $this->getJson('/api/v1/health/ready');
        config(['cache.default' => 'array']);
        $response->assertStatus(503)->assertJsonPath('error.code', 'not_ready');
        $statuses = $this->statuses($response, 'error.details.checks');
        $this->assertSame('fail', $statuses['redis']);
        $this->assertSame('fail', $statuses['queue']);
        $this->assertNoLeaks($response);
    }

    public function test_storage_failure_is_503(): void
    {
        $disk = Mockery::mock(Filesystem::class);
        $disk->shouldReceive('put')->andThrow(new RuntimeException('s3 bucket storeplix-media at minio:9000 denied'));
        Storage::set('public', $disk);
        $response = $this->getJson('/api/v1/health/ready')->assertStatus(503);
        $this->assertSame('fail', $this->statuses($response, 'error.details.checks')['storage']);
        $this->assertStringNotContainsString('minio', (string) $response->getContent());
        $this->assertNoLeaks($response);
    }

    public function test_gotenberg_is_checked_only_as_the_pdf_driver(): void
    {
        config(['documents.driver' => 'gotenberg', 'documents.gotenberg.url' => 'http://gotenberg:3000']);
        Http::fake(['gotenberg:3000/health' => Http::sequence()->push(['status' => 'down'], 503)->push(['status' => 'up'])]);
        $response = $this->getJson('/api/v1/health/ready')->assertStatus(503);
        $this->assertSame('fail', $this->statuses($response, 'error.details.checks')['gotenberg']);
        $this->assertNoLeaks($response);

        $this->getJson('/api/v1/health/ready')->assertOk();
    }

    public function test_readiness_is_throttled_per_ip(): void
    {
        for ($i = 0; $i < 120; $i++) {
            $this->getJson('/api/v1/health/ready')->assertOk();
        }
        $this->getJson('/api/v1/health/ready')->assertStatus(429)->assertJsonPath('error.code', 'rate_limited');
        $this->getJson('/api/v1/health')->assertOk(); // liveness is not throttled with it
    }
}
