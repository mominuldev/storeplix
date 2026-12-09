<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Observability\Health\ProviderStatus;
use App\Domain\Observability\Health\Windows;
use App\Domain\Sms\SmsGateway;
use App\Support\Observability\Keys;
use App\Support\Observability\Metrics\MetricsRegistry;
use App\Support\Observability\Providers\ProviderCallRecorder;
use App\Support\Observability\Providers\ProviderHostMap;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Events\ResponseReceived;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Http;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\ObservabilityFixtures;
use Tests\TestCase;

/**
 * PHASE-9A P9A-16 – P9A-18, S357: passive recording through Laravel HTTP client events (VERIFIED: `Http::fake`
 * responses fire `ResponseReceived` on Laravel 13), the host map from configured base URLs only, outcome classes,
 * merchant hosts ignored, explicit recording (SMS gateway); the provider status matrix.
 */
#[Group('observability')]
#[Group('security')]
class ProviderHealthTest extends TestCase
{
    use ObservabilityFixtures, RefreshDatabase;

    private function window(string $provider): array
    {
        // The current and the previous minute together: calls made just before a minute boundary land in the earlier
        // bucket, so reading only "now" flaked when a test crossed hh:mm:00.
        return Windows::sum(app(Windows::class)->providerMinutes($provider, 2));
    }

    public function test_faked_responses_fire_response_received(): void
    {
        $fired = 0;
        Event::listen(ResponseReceived::class, function () use (&$fired): void {
            $fired++;
        });
        Http::fake(['*' => Http::response(['ok' => true])]);
        Http::get('https://tokenized.sandbox.bka.sh/v2/tokenized-checkout/token/grant');
        $this->assertSame(1, $fired);
    }

    public function test_host_map_comes_from_configured_base_urls_only(): void
    {
        $map = app(ProviderHostMap::class)->all();
        $this->assertSame('bkash', $map['tokenized.sandbox.bka.sh']);
        $this->assertSame('sslcommerz', $map['securepay.sslcommerz.com']);
        $this->assertSame('pathao', $map['api-hermes.pathao.com']);
        $this->assertSame('steadfast', $map['portal.packzy.com']);
        $this->assertSame('meta', $map['graph.facebook.com']);
        $this->assertSame('google_merchant', $map['merchantapi.googleapis.com']);
        $this->assertSame('cloudflare', $map['api.cloudflare.com']);
        $this->assertArrayNotHasKey('www.google-analytics.com', $map);
        $this->assertArrayNotHasKey('cloudflare-dns.com', $map);
    }

    public function test_outcome_classes_and_merchant_hosts(): void
    {
        Http::fake([
            'tokenized.sandbox.bka.sh/v2/tokenized-checkout/ok' => Http::response([], 200),
            'tokenized.sandbox.bka.sh/v2/tokenized-checkout/unauth' => Http::response([], 401),
            'tokenized.sandbox.bka.sh/v2/tokenized-checkout/bad' => Http::response([], 422),
            'tokenized.sandbox.bka.sh/v2/tokenized-checkout/limit' => Http::response([], 429),
            'tokenized.sandbox.bka.sh/v2/tokenized-checkout/err' => Http::response([], 502),
            'api-hermes.pathao.com/*' => Http::failedConnection(),
            'hooks.merchant-shop.test/*' => Http::response([], 500),
            'gtm.merchant-shop.test/*' => Http::response([], 200),
        ]);
        foreach (['ok', 'unauth', 'bad', 'limit', 'err'] as $path) {
            Http::get('https://tokenized.sandbox.bka.sh/v2/tokenized-checkout/'.$path);
        }
        try {
            Http::get('https://api-hermes.pathao.com/aladdin/api/v1/orders');
        } catch (ConnectionException) {
        }
        Http::post('https://hooks.merchant-shop.test/webhook', ['x' => 1]);
        Http::get('https://gtm.merchant-shop.test/collect');

        $bkash = $this->window('bkash');
        $this->assertSame(5, $bkash['n']);
        $this->assertSame(2, $bkash['err'], '5xx + 429');
        $this->assertSame(0, $bkash['to']);
        $pathao = $this->window('pathao');
        $this->assertSame(1, $pathao['n']);
        $this->assertSame(1, $pathao['to']);

        $counters = $this->obsStore()->hash(Keys::metric(MetricsRegistry::PROVIDER_CALLS));
        $this->assertSame('3', $counters['provider=bkash,outcome=ok']);
        $this->assertSame('2', $counters['provider=bkash,outcome=error']);
        $this->assertSame('1', $counters['provider=pathao,outcome=timeout']);
        $this->assertCount(3, $counters, 'merchant hosts are never counted');
        foreach (array_keys($counters) as $labels) {
            $this->assertStringNotContainsString('merchant-shop', $labels);
        }
    }

    public function test_the_sms_gateway_records_explicitly(): void
    {
        config(['sms.driver' => 'revesms', 'sms.revesms.base_url' => 'https://smpp.revesms.test:7790', 'sms.revesms.api_key' => 'k', 'sms.revesms.secret_key' => 's',
            'sms.revesms.caller_id' => 'StorePlix']);
        $this->app->forgetInstance(SmsGateway::class);
        Http::fake(['smpp.revesms.test:7790/*' => Http::response(['Status' => '0', 'Message_ID' => 1])]);
        app(SmsGateway::class)->send('8801711223344', 'Hello');
        $sms = $this->window('sms');
        $this->assertSame(1, $sms['n']);
        $this->assertSame(0, $sms['err'] + $sms['to']);
    }

    public function test_explicit_record_and_outcome_mapping(): void
    {
        $this->assertSame('ok', ProviderCallRecorder::outcomeForStatus(200));
        $this->assertSame('ok', ProviderCallRecorder::outcomeForStatus(401));
        $this->assertSame('error', ProviderCallRecorder::outcomeForStatus(429));
        $this->assertSame('error', ProviderCallRecorder::outcomeForStatus(503));
        $this->assertSame('timeout', ProviderCallRecorder::outcomeForStatus(null));
        ProviderCallRecorder::record('anthropic', 'ok', hrtime(true));
        $this->assertSame(1, $this->window('anthropic')['n']);
    }

    /**
     * @param  list<array{0: int, 1: int, 2: int, 3?: float}>  $minutes  oldest → newest: [calls, errors, timeouts, latency s]
     */
    private function seedCalls(string $provider, array $minutes, CarbonImmutable $now): void
    {
        $registry = app(MetricsRegistry::class);
        $count = count($minutes);
        foreach ($minutes as $i => $m) {
            $at = $now->subMinutes($count - 1 - $i);
            [$calls, $errors, $timeouts] = $m;
            for ($c = 0; $c < $calls; $c++) {
                $outcome = $c < $errors ? 'error' : ($c < $errors + $timeouts ? 'timeout' : 'ok');
                $registry->recordProvider($provider, $outcome, $outcome === 'timeout' ? null : ($m[3] ?? 0.3), $at);
            }
        }
    }

    public function test_provider_status_matrix(): void
    {
        $now = CarbonImmutable::now();
        $status = fn (string $p) => app(ProviderStatus::class)->evaluate($p, $now);

        $this->assertSame(['unknown', 'No calls in 30 min'], [$status('nagad')['status'], $status('nagad')['reason']]);

        $this->seedCalls('bkash', [[4, 3, 0], [3, 2, 0], [5, 1, 2]], $now); // three busy minutes, each ≥ 50 % failing
        $this->assertSame('down', $status('bkash')['status']);

        $this->seedCalls('pathao', [[4, 3, 0], [1, 1, 0], [4, 0, 0]], $now); // the newest busy window is healthy
        $this->assertNotSame('down', $status('pathao')['status']);

        $this->seedCalls('redx', [[3, 3, 0], [3, 3, 0]], $now); // only two busy failing windows
        $this->assertNotSame('down', $status('redx')['status']);

        $this->seedCalls('steadfast', [[10, 1, 0], [10, 1, 0]], $now); // 10 % errors over 5 min
        $this->assertSame(['degraded', 'Errors 10 %'], [$status('steadfast')['status'], $status('steadfast')['reason']]);

        $this->seedCalls('sslcommerz', [[3, 0, 0, 4.0], [3, 0, 0, 4.0]], $now); // p95 above 3 s
        $s = $status('sslcommerz');
        $this->assertSame('degraded', $s['status']);
        $this->assertStringStartsWith('p95 ', (string) $s['reason']);

        $this->seedCalls('sms', [[6, 0, 0, 4.0]], $now); // SMS slow threshold is 5 s
        $this->assertSame('operational', $status('sms')['status']);

        $this->seedCalls('meta', [[2, 0, 0]], $now); // under the 5-call minimum
        $this->assertSame('operational', $status('meta')['status']);
        $this->assertSame(2, $status('meta')['metrics']['calls_1h']);

        $this->seedCalls('cloudflare', [[1, 0, 0]], $now->subMinutes(31));
        $this->assertSame('unknown', $status('cloudflare')['status']);
    }
}
