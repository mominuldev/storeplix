<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Security\Csp\CspCounter;
use App\Domain\Security\Csp\CspIntake;
use App\Domain\Tenancy\Database\RlsTables;
use App\Support\Observability\Keys;
use App\Support\Observability\Metrics\MetricsRegistry;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Schema;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\SpaBrowser;
use Tests\TestCase;

/**
 * PHASE-9D §2.5 / §5.1 (P9D-5, S391): both intake routes (204 always, 413 over 16 KB, 429 `rate_limited`), the SPA route
 * without session / CSRF, the storefront route's key + host validation (host never stored), Redis groups with the field
 * cap, flush (totals set, idempotent), prune (30 days), metrics, and that nothing but the five group values is kept.
 */
#[Group('security')]
#[Group('csp')]
class CspReportIntakeTest extends TestCase
{
    use RefreshDatabase, SpaBrowser;

    private function legacy(array $overrides = []): string
    {
        return (string) json_encode(['csp-report' => $overrides + [
            'document-uri' => 'https://app.storeplix.test/orders/01HX9Z8Y7W6V5T4S3R2Q1P0N9M?token=tok-secret-123',
            'referrer' => 'https://ref.example.com/?email=shopper@example.com',
            'effective-directive' => 'script-src-elem',
            'blocked-uri' => 'https://evil.example.com/x.js?sid=987654',
            'disposition' => 'enforce',
            'script-sample' => 'leak 01712345678',
            'source-file' => 'https://app.storeplix.test/assets/a.js',
            'line-number' => 1,
        ]]);
    }

    private function report(string $uri, string $body, string $type = 'application/csp-report', array $server = []): TestResponse
    {
        return $this->call('POST', $uri, [], [], [], $server + ['CONTENT_TYPE' => $type, 'HTTP_USER_AGENT' => 'Mozilla/5.0 secret-ua'], $body);
    }

    /** @return array<string, string> */
    private function counts(): array
    {
        return app(ObservabilityStore::class)->hash(CspCounter::key(CarbonImmutable::now()));
    }

    private function sfServer(string $host, array $extra = []): array
    {
        return $extra + [
            'HTTP_X_STOREFRONT_KEY' => (string) config('storeplix.storefront_api_key'),
            'HTTP_X_STOREFRONT_HOST' => $host,
            'HTTP_X_STOREFRONT_CLIENT_IP' => '198.51.100.20',
        ];
    }

    public function test_spa_report_is_counted_as_a_group_only(): void
    {
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy())->assertNoContent();

        $this->assertSame(['merchant|enforce|script-src-elem|https://evil.example.com|/orders/:orderId' => '1'], $this->counts());
        $this->assertSame(1, app(CspCounter::class)->flush(1));
        $row = (array) $this->platformTable('csp_violation_counts')->first();
        $this->assertSame(['merchant', 'enforce', 'script-src-elem', 'https://evil.example.com', '/orders/:orderId', 1],
            [$row['app'], $row['disposition'], $row['directive'], $row['blocked'], $row['page'], (int) $row['count']]);

        $everything = json_encode([$this->counts(), $this->platformTable('csp_violation_counts')->get()]);
        foreach (['tok-secret-123', '01HX9Z8Y7W6V5T4S3R2Q1P0N9M', 'shopper@example.com', '01712345678', '987654', 'secret-ua', 'ref.example.com', 'app.storeplix.test', '127.0.0.1'] as $leak) {
            $this->assertStringNotContainsString($leak, (string) $everything, $leak);
        }
        $this->assertSame(['id', 'hour_start', 'app', 'disposition', 'directive', 'blocked', 'page', 'count', 'updated_at'], Schema::getColumnListing('csp_violation_counts'));
    }

    public function test_reporting_api_format_and_other_content_types(): void
    {
        $items = [
            ['type' => 'csp-violation', 'url' => 'https://admin.storeplix.test/team', 'body' => ['documentURL' => 'https://admin.storeplix.test/merchants/01HX', 'effectiveDirective' => 'img-src', 'blockedURL' => 'data', 'disposition' => 'report']],
            ['type' => 'csp-violation', 'body' => ['documentURL' => 'https://admin.storeplix.test/merchants/01HY', 'effectiveDirective' => 'img-src', 'blockedURL' => 'data', 'disposition' => 'report']],
            ['type' => 'network-error', 'body' => []],
        ];
        $this->report('/api/v1/csp-reports?app=admin', (string) json_encode($items), 'application/reports+json')->assertNoContent();
        $this->report('/api/v1/csp-reports?app=admin', $this->legacy(['document-uri' => 'https://admin.storeplix.test/', 'blocked-uri' => 'chrome-extension://abc/x.js']), 'application/json')->assertNoContent();
        $this->report('/api/v1/csp-reports?app=admin', $this->legacy(['document-uri' => 'https://admin.storeplix.test/', 'blocked-uri' => 'inline']), 'text/plain')->assertNoContent();

        $this->assertSame([
            'admin|report|img-src|data|/merchants/:id' => '2',
            'admin|enforce|script-src-elem|extension|/' => '1',
            'admin|enforce|script-src-elem|inline|/' => '1',
        ], $this->counts());
    }

    public function test_anything_unparseable_or_unknown_still_answers_204_without_counting(): void
    {
        foreach (['', 'not json', '[]', '{"x":1}', '{"csp-report":[]}', str_repeat('[', 50).str_repeat(']', 50)] as $body) {
            $this->report('/api/v1/csp-reports?app=merchant', $body)->assertNoContent();
        }
        foreach (['/api/v1/csp-reports', '/api/v1/csp-reports?app=storefront', '/api/v1/csp-reports?app=tenant', '/api/v1/csp-reports?app[]=merchant'] as $uri) {
            $this->report($uri, $this->legacy())->assertNoContent();
        }
        $this->assertSame([], $this->counts());

        $metrics = app(ObservabilityStore::class)->hash(Keys::metric(MetricsRegistry::CSP_REPORTS_DROPPED));
        $this->assertSame('4', $metrics['reason=invalid_app'] ?? null);
        $this->assertGreaterThanOrEqual(3, (int) ($metrics['reason=unparseable'] ?? 0));
        $this->assertGreaterThanOrEqual(2, (int) ($metrics['reason=not_csp'] ?? 0));
    }

    public function test_body_over_16_kb_is_413(): void
    {
        $big = $this->legacy(['script-sample' => str_repeat('a', 16400)]);
        $this->report('/api/v1/csp-reports?app=merchant', $big)->assertStatus(413)->assertJsonPath('error.code', 'payload_too_large');
        // without a usable Content-Length (read with a cap)
        $this->report('/api/v1/csp-reports?app=merchant', $big, 'application/csp-report', ['CONTENT_LENGTH' => ''])->assertStatus(413);
        $exact = str_pad('', 16384, ' ');
        $this->report('/api/v1/csp-reports?app=merchant', $exact)->assertNoContent();
        $this->assertSame([], $this->counts());
        $this->assertSame('2', app(ObservabilityStore::class)->hash(Keys::metric(MetricsRegistry::CSP_REPORTS_DROPPED))['reason=too_large'] ?? null);
    }

    public function test_spa_route_needs_no_session_and_no_csrf_from_the_spa_origin(): void
    {
        $this->useSpaBrowser();
        $res = $this->call('POST', '/api/v1/csp-reports?app=merchant', [], [], [], [
            'CONTENT_TYPE' => 'application/csp-report', 'HTTP_ORIGIN' => 'http://localhost:5183', 'HTTP_REFERER' => 'http://localhost:5183/orders',
        ], $this->legacy());
        $res->assertNoContent();
        $this->assertNull($res->headers->getCookies()[0] ?? null, 'no session cookie is started');
        $this->assertCount(1, $this->counts());
    }

    public function test_limiter_per_ip_and_global(): void
    {
        config(['security.csp.per_ip_per_minute' => 3, 'security.csp.global_per_minute' => 5]);
        for ($i = 0; $i < 3; $i++) {
            $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(), 'application/csp-report', ['REMOTE_ADDR' => '203.0.113.1'])->assertNoContent();
        }
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(), 'application/csp-report', ['REMOTE_ADDR' => '203.0.113.1'])
            ->assertStatus(429)->assertJsonPath('error.code', 'rate_limited')->assertHeader('Retry-After');
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(), 'application/csp-report', ['REMOTE_ADDR' => '203.0.113.2'])->assertNoContent();
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(), 'application/csp-report', ['REMOTE_ADDR' => '203.0.113.3'])->assertNoContent();
        // global budget (5) spent across IPs
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(), 'application/csp-report', ['REMOTE_ADDR' => '203.0.113.4'])->assertStatus(429);

        $this->assertSame('5', array_values($this->counts())[0]);
        $this->assertSame('2', app(ObservabilityStore::class)->hash(Keys::metric(MetricsRegistry::CSP_REPORTS_DROPPED))['reason=rate_limited'] ?? null);
    }

    public function test_storefront_route_validates_key_and_host_and_never_stores_the_host(): void
    {
        [, $tenant] = $this->merchant();
        $store = $this->storeFor($tenant, 'csp-shop', ['shop.example.com']);
        $body = $this->legacy([
            'document-uri' => 'https://shop.example.com/pay/tok-secret-123',
            'effective-directive' => 'img-src',
            'blocked-uri' => 'https://shop.example.com/logo.png',
        ]);

        $this->report('/api/v1/storefront/csp-reports', $body, 'application/csp-report', $this->sfServer('shop.example.com'))->assertNoContent();
        $this->report('/api/v1/storefront/csp-reports', $this->legacy(['document-uri' => 'https://csp-shop.storeplix.test/products/a', 'effective-directive' => 'img-src', 'blocked-uri' => 'https://images.example.org/a.jpg']),
            'application/csp-report', $this->sfServer('csp-shop.storeplix.test'))->assertNoContent();

        // unknown host → 404 like every storefront call; missing / wrong key → 401
        $this->report('/api/v1/storefront/csp-reports', $body, 'application/csp-report', $this->sfServer('unknown.example.net'))
            ->assertNotFound()->assertJsonPath('error.code', 'store_not_found');
        $this->report('/api/v1/storefront/csp-reports', $body, 'application/csp-report', ['HTTP_X_STOREFRONT_HOST' => 'shop.example.com'])->assertUnauthorized();
        $this->report('/api/v1/storefront/csp-reports', $body, 'application/csp-report', $this->sfServer('shop.example.com', ['HTTP_X_STOREFRONT_KEY' => 'wrong']))->assertUnauthorized();

        $counts = $this->counts();
        $this->assertSame([
            'storefront|enforce|img-src|self|/pay/[token]' => '1',
            'storefront|enforce|img-src|https://images.example.org|/products/[slug]' => '1',
        ], $counts);
        app(CspCounter::class)->flush(1);
        $dump = (string) json_encode([$counts, $this->platformTable('csp_violation_counts')->get()]);
        foreach (['shop.example.com', 'csp-shop', $tenant->id, $store->id, '198.51.100.20', 'tok-secret-123'] as $leak) {
            $this->assertStringNotContainsString($leak, $dump, $leak);
        }
    }

    public function test_storefront_limiter_keys_by_the_forwarded_shopper_ip(): void
    {
        config(['security.csp.per_ip_per_minute' => 1]);
        [, $tenant] = $this->merchant();
        $this->storeFor($tenant, 'csp-rl');
        $host = 'csp-rl.storeplix.test';
        $this->report('/api/v1/storefront/csp-reports', $this->legacy(), 'application/csp-report', $this->sfServer($host))->assertNoContent();
        $this->report('/api/v1/storefront/csp-reports', $this->legacy(), 'application/csp-report', $this->sfServer($host))->assertStatus(429);
        $this->report('/api/v1/storefront/csp-reports', $this->legacy(), 'application/csp-report', $this->sfServer($host, ['HTTP_X_STOREFRONT_CLIENT_IP' => '198.51.100.21']))->assertNoContent();
    }

    public function test_field_cap_folds_new_groups_into_other(): void
    {
        config(['security.csp.fields_per_hour' => 10]); // 6 overflow slots reserved → 4 regular groups
        for ($i = 1; $i <= 6; $i++) {
            $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(['blocked-uri' => "https://h{$i}.example.com/x"]))->assertNoContent();
        }
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(['blocked-uri' => 'https://h1.example.com/again']))->assertNoContent();

        $counts = $this->counts();
        $this->assertCount(5, $counts);
        $this->assertSame('2', $counts['merchant|enforce|script-src-elem|https://h1.example.com|/orders/:orderId']);
        $this->assertSame('2', $counts['merchant|enforce|other|other|other']);
    }

    public function test_flush_sets_totals_idempotently_and_prune_keeps_30_days(): void
    {
        $now = CarbonImmutable::parse('2026-12-04 10:20:00', 'UTC');
        CarbonImmutable::setTestNow($now);
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy())->assertNoContent();
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy())->assertNoContent();

        $this->artisan('security:flush-csp-reports')->assertSuccessful();
        $this->artisan('security:flush-csp-reports')->assertSuccessful();
        $this->assertSame(1, $this->platformTable('csp_violation_counts')->count());
        $this->assertSame(2, (int) $this->platformTable('csp_violation_counts')->value('count'));

        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy())->assertNoContent();
        $this->artisan('security:flush-csp-reports', ['--hours' => 1])->assertSuccessful();
        $this->assertSame(3, (int) $this->platformTable('csp_violation_counts')->value('count'));
        $this->artisan('security:flush-csp-reports', ['--hours' => 0])->assertExitCode(2);

        // an hour later the previous hour is still flushed (default 3 hours)
        CarbonImmutable::setTestNow($now->addHour());
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy())->assertNoContent();
        $this->artisan('security:flush-csp-reports')->assertSuccessful();
        $this->assertSame(2, $this->platformTable('csp_violation_counts')->count());

        // prune: rows older than 30 days go
        $this->platformTable('csp_violation_counts')->insert(['id' => '01JOLD0000000000000000000A', 'hour_start' => $now->subDays(31), 'app' => 'admin', 'disposition' => 'enforce',
            'directive' => 'img-src', 'blocked' => 'data', 'page' => '/', 'count' => 1, 'updated_at' => $now->subDays(31)]);
        $this->platformTable('csp_violation_counts')->insert(['id' => '01JNEW0000000000000000000A', 'hour_start' => $now->subDays(29), 'app' => 'admin', 'disposition' => 'enforce',
            'directive' => 'img-src', 'blocked' => 'data', 'page' => '/', 'count' => 1, 'updated_at' => $now->subDays(29)]);
        $this->artisan('security:prune-csp-reports')->assertSuccessful();
        $this->assertSame(0, $this->platformTable('csp_violation_counts')->where('id', '01JOLD0000000000000000000A')->count());
        $this->assertSame(1, $this->platformTable('csp_violation_counts')->where('id', '01JNEW0000000000000000000A')->count());
        CarbonImmutable::setTestNow();
    }

    public function test_metrics_are_exported_with_fixed_labels(): void
    {
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy(['disposition' => 'report']))->assertNoContent();
        $this->report('/api/v1/csp-reports?app=admin', 'junk')->assertNoContent();
        $metrics = app(ObservabilityStore::class)->hash(Keys::metric(MetricsRegistry::CSP_REPORTS));
        $this->assertSame(['app=merchant,disposition=report' => '1'], $metrics);

        config(['observability.metrics_token' => 'tok-metrics-test-123456']);
        $body = (string) $this->get('/api/v1/internal/metrics', ['Authorization' => 'Bearer tok-metrics-test-123456'])->getContent();
        $this->assertStringContainsString('storeplix_csp_reports_total{app="merchant",disposition="report"} 1', $body);
        $this->assertStringContainsString('storeplix_csp_reports_dropped_total{reason="unparseable"} 1', $body);
    }

    public function test_store_failure_still_answers_204_and_logs_no_body(): void
    {
        Log::spy();
        $this->app->instance(CspIntake::class, new CspIntake(
            new CspCounter(new class implements ObservabilityStore
            {
                public function increment(array $increments, array $ttls = []): void {}

                public function incrementCapped(string $key, string $field, string $overflowField, int $maxFields, int $amount, int $ttl): string
                {
                    throw new \RuntimeException('redis down');
                }

                public function hash(string $key): array
                {
                    return [];
                }

                public function hashes(array $keys): array
                {
                    return [];
                }

                public function putHash(string $key, array $fields, ?int $ttl = null): void {}

                public function get(string $key): ?string
                {
                    return null;
                }

                public function put(string $key, string $value, ?int $ttl = null): void {}

                public function forget(string ...$keys): void {}

                public function ping(): float
                {
                    return 0.0;
                }

                public function memory(): array
                {
                    return ['used' => null, 'max' => null];
                }
            }),
            app(MetricsRegistry::class),
        ));
        $this->report('/api/v1/csp-reports?app=merchant', $this->legacy())->assertNoContent();
        Log::shouldHaveReceived('warning')->withArgs(fn (string $event, array $ctx = []) => $event === 'security.csp_report_store_failed'
            && ! str_contains((string) json_encode($ctx), 'evil.example.com'))->once();
    }

    public function test_the_table_is_platform_only(): void
    {
        $this->assertContains('csp_violation_counts', RlsTables::PLATFORM);
        $this->assertContains('csp_violation_counts', RlsTables::APP_REVOKED);
    }
}
