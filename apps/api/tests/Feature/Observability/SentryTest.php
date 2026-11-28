<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Shared\Http\ApiException;
use Illuminate\Support\Facades\Route;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Sentry\HttpClient\HttpClientInterface;
use Sentry\HttpClient\Request as SentryRequest;
use Sentry\HttpClient\Response as SentryResponse;
use Sentry\Options;
use Sentry\SentrySdk;
use Sentry\State\HubInterface;
use Tests\TestCase;

/**
 * PHASE-9A P9A-9, S360 (transport spy): with an empty DSN nothing is ever sent; with a DSN, an unhandled 5xx reaches
 * Sentry scrubbed (user id only, request id / surface tags, no body, cookies or headers) and 4xx errors are not
 * reported.
 */
#[Group('observability')]
#[Group('security')]
class SentryTest extends TestCase
{
    private SentryHttpSpy $spy;

    protected function setUp(): void
    {
        parent::setUp();
        $this->spy = new SentryHttpSpy;
        Route::middleware('api')->group(function (): void {
            Route::post('api/v1/test-sentry/boom', fn () => throw new RuntimeException('exploded for 01712345678 with Bearer tok123456'))->name('test.sentry.boom');
            Route::get('api/v1/test-sentry/teapot', fn () => throw new ApiException(409, 'conflict', 'nope'))->name('test.sentry.conflict');
        });
    }

    private function useSentry(?string $dsn): void
    {
        config(['sentry.dsn' => $dsn, 'sentry.http_client' => $this->spy]);
        $this->app->forgetInstance(HubInterface::class);
        SentrySdk::setCurrentHub($this->app->make(HubInterface::class));
    }

    public function test_empty_dsn_sends_nothing(): void
    {
        $this->useSentry(null);
        $this->postJson('/api/v1/test-sentry/boom', ['password' => 'x'])->assertStatus(500);
        $this->assertSame([], $this->spy->bodies);
    }

    public function test_with_a_dsn_a_5xx_is_reported_scrubbed_and_4xx_is_not(): void
    {
        $this->useSentry('https://publickey@o0.ingest.sentry.test/1');
        $this->withHeaders(['X-Request-Id' => 'sentry-test-0001', 'Cookie' => 'sp_session=abc'])
            ->postJson('/api/v1/test-sentry/boom', ['password' => 'hunter2', 'phone' => '01712345678'])->assertStatus(500);
        $this->getJson('/api/v1/test-sentry/teapot')->assertStatus(409);
        $this->getJson('/api/v1/no-such-thing')->assertNotFound();

        $this->assertCount(1, $this->spy->bodies, 'only the 500 is reported');
        $body = $this->spy->bodies[0];
        foreach (['hunter2', '01712345678', 'tok123456', 'sp_session=abc'] as $secret) {
            $this->assertStringNotContainsString($secret, $body, $secret);
        }
        $this->assertStringContainsString('sentry-test-0001', $body);
        $this->assertStringContainsString('"surface":"api"', $body);
    }
}

final class SentryHttpSpy implements HttpClientInterface
{
    /** @var list<string> */
    public array $bodies = [];

    public function sendRequest(SentryRequest $request, Options $options): SentryResponse
    {
        $this->bodies[] = (string) $request->getStringBody();

        return new SentryResponse(200, [], '');
    }
}
