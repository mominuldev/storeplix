<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Security\Http\SecurityHeaders;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\Route;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Feature\Developer\ApiKeys\ApiKeyFixtures;
use Tests\TestCase;

/**
 * PHASE-9D §2.3 / §2.4 / §2.6 (P9D-6, P9D-7, P9D-10, S392, S393, S397): the API header baseline on every response
 * (success, 401/404/405/429, health, web route), controllers' own CSP / Referrer-Policy / Cache-Control kept, no-store
 * only for authenticated requests, HSTS only when enabled + secure (never localhost), trusted proxies from config.
 */
#[Group('security')]
class SecurityHeadersTest extends TestCase
{
    use ApiKeyFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
    }

    private function assertBaseline(TestResponse $res): void
    {
        $res->assertHeader('X-Content-Type-Options', 'nosniff')
            ->assertHeader('Permissions-Policy', SecurityHeaders::PERMISSIONS_POLICY)
            ->assertHeader('Cross-Origin-Opener-Policy', 'same-origin')
            ->assertHeaderMissing('X-Powered-By')
            ->assertHeaderMissing('X-XSS-Protection');
        $this->assertNotNull($res->headers->get('Referrer-Policy'));
        $this->assertNotNull($res->headers->get('X-Frame-Options'));
        $this->assertCount(1, $res->headers->all('content-security-policy') ?: [null], 'no duplicate CSP');
        $this->assertCount(1, $res->headers->all('x-content-type-options'));
    }

    public function test_every_kind_of_api_response_carries_the_baseline(): void
    {
        $responses = [
            'health' => $this->getJson('/api/v1/health'),
            'unauthenticated' => $this->getJson('/api/v1/auth/me'),
            'not found' => $this->getJson('/api/v1/does-not-exist'),
            'method not allowed' => $this->deleteJson('/api/v1/health'),
            'web root' => $this->get('/'),
            'up' => $this->get('/up'),
            'storefront 401' => $this->getJson('/api/v1/storefront/config'),
        ];
        foreach ($responses as $name => $res) {
            $this->assertBaseline($res);
            $res->assertHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
                ->assertHeader('X-Frame-Options', 'DENY')
                ->assertHeader('Content-Security-Policy', SecurityHeaders::CSP);
            $this->assertStringNotContainsString('no-store', (string) $res->headers->get('Cache-Control'), $name);
            $res->assertHeaderMissing('Strict-Transport-Security');
        }
    }

    public function test_a_rate_limited_answer_carries_the_baseline(): void
    {
        config(['security.csp.per_ip_per_minute' => 1]);
        $this->call('POST', '/api/v1/csp-reports?app=merchant', [], [], [], ['CONTENT_TYPE' => 'application/csp-report'], '{}')->assertNoContent();
        $res = $this->call('POST', '/api/v1/csp-reports?app=merchant', [], [], [], ['CONTENT_TYPE' => 'application/csp-report'], '{}');
        $res->assertStatus(429);
        $this->assertBaseline($res);
    }

    public function test_authenticated_session_responses_are_no_store(): void
    {
        [$user] = $this->merchant();
        $res = $this->getJson('/api/v1/auth/me', ['X-Testing-User' => $user->id])->assertOk();
        $this->assertBaseline($res);
        $this->assertSame('no-store, private', $res->headers->get('Cache-Control'));
    }

    public function test_authenticated_http10_responses_are_no_store(): void
    {
        // P9DA-QA-2: for HTTP/1.0 Symfony's computed default is `private, must-revalidate`, which must count as unset.
        [$user] = $this->merchant();
        $res = $this->withServerVariables(['SERVER_PROTOCOL' => 'HTTP/1.0'])
            ->getJson('/api/v1/auth/me', ['X-Testing-User' => $user->id])->assertOk();
        $this->assertStringContainsString('no-store', (string) $res->headers->get('Cache-Control'));
    }

    public function test_api_key_responses_are_no_store(): void
    {
        [, , , $h] = $this->devShop();
        [, $plain] = $this->createKey($h, ['products:read']);
        $res = $this->ext($plain, 'GET', '/me')->assertOk();
        $this->assertBaseline($res);
        $this->assertSame('no-store, private', $res->headers->get('Cache-Control'));
    }

    public function test_a_controllers_own_headers_are_kept(): void
    {
        Route::middleware('api')->get('/api/v1/__test/own-headers', fn () => response('x', 200, [
            'Content-Security-Policy' => "sandbox; default-src 'none'",
            'Referrer-Policy' => 'no-referrer',
            'X-Frame-Options' => 'SAMEORIGIN',
            'Cache-Control' => 'public, max-age=60',
            'X-Powered-By' => 'PHP/8.4',
        ]));
        [$user] = $this->merchant();
        $res = $this->get('/api/v1/__test/own-headers', ['X-Testing-User' => $user->id])->assertOk();
        $res->assertHeader('Content-Security-Policy', "sandbox; default-src 'none'")
            ->assertHeader('Referrer-Policy', 'no-referrer')
            ->assertHeader('X-Frame-Options', 'SAMEORIGIN')
            ->assertHeaderMissing('X-Powered-By');
        $this->assertStringContainsString('max-age=60', (string) $res->headers->get('Cache-Control'));
        $this->assertCount(1, $res->headers->all('content-security-policy'));
    }

    public function test_pdf_downloads_get_no_api_csp(): void
    {
        Route::get('/api/v1/__test/pdf', fn () => response('%PDF-1.4', 200, ['Content-Type' => 'application/pdf']));
        $res = $this->get('/api/v1/__test/pdf')->assertOk();
        $res->assertHeaderMissing('Content-Security-Policy')->assertHeader('X-Content-Type-Options', 'nosniff');
    }

    public function test_hsts_only_when_enabled_and_secure_and_never_on_localhost(): void
    {
        $this->getJson('https://api.storeplix.test/api/v1/health')->assertHeaderMissing('Strict-Transport-Security'); // disabled

        config(['security.hsts.enabled' => true]);
        $this->getJson('http://api.storeplix.test/api/v1/health')->assertHeaderMissing('Strict-Transport-Security'); // not secure
        $this->getJson('https://api.storeplix.test/api/v1/health')
            ->assertHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        $this->getJson('https://localhost/api/v1/health')->assertHeaderMissing('Strict-Transport-Security');
        $this->getJson('https://api.localhost/api/v1/health')->assertHeaderMissing('Strict-Transport-Security');

        // X-Forwarded-Proto counts only from a trusted proxy
        $forwarded = ['HTTP_X_FORWARDED_PROTO' => 'https', 'REMOTE_ADDR' => '10.0.0.5'];
        $this->call('GET', 'http://api.storeplix.test/api/v1/health', [], [], [], $forwarded)->assertHeaderMissing('Strict-Transport-Security');
        config(['trustedproxy.proxies' => ['10.0.0.0/8']]);
        $this->call('GET', 'http://api.storeplix.test/api/v1/health', [], [], [], $forwarded)
            ->assertHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    public function test_trusted_proxies_come_from_config_at_request_time(): void
    {
        Route::get('/api/v1/__test/ip', fn (Request $r) => response()->json(['data' => ['ip' => $r->ip()]]));
        $server = ['REMOTE_ADDR' => '10.1.2.3', 'HTTP_X_FORWARDED_FOR' => '203.0.113.9'];

        config(['trustedproxy.proxies' => null]);
        $this->call('GET', '/api/v1/__test/ip', [], [], [], $server)->assertJsonPath('data.ip', '10.1.2.3');

        // what `php artisan optimize` keeps: the config value, read per request (no env())
        config(['trustedproxy.proxies' => ['10.0.0.0/8']]);
        $this->call('GET', '/api/v1/__test/ip', [], [], [], $server)->assertJsonPath('data.ip', '203.0.113.9');

        config(['trustedproxy.proxies' => '*']);
        $this->call('GET', '/api/v1/__test/ip', [], [], [], $server)->assertJsonPath('data.ip', '203.0.113.9');

        config(['trustedproxy.proxies' => ['192.168.0.1']]);
        $this->call('GET', '/api/v1/__test/ip', [], [], [], $server)->assertJsonPath('data.ip', '10.1.2.3');
    }

    public function test_the_proxy_list_is_never_read_from_env_at_boot(): void
    {
        $bootstrap = (string) file_get_contents(base_path('bootstrap/app.php'));
        $this->assertStringNotContainsString("env('TRUSTED_PROXIES'", $bootstrap);
        $this->assertStringNotContainsString('trustProxies(', $bootstrap);

        $parse = function (string $value): mixed {
            $_ENV['TRUSTED_PROXIES'] = $_SERVER['TRUSTED_PROXIES'] = $value;
            putenv('TRUSTED_PROXIES='.$value);
            try {
                return (require config_path('trustedproxy.php'))['proxies'];
            } finally {
                unset($_ENV['TRUSTED_PROXIES'], $_SERVER['TRUSTED_PROXIES']);
                putenv('TRUSTED_PROXIES');
            }
        };
        $this->assertNull($parse(''));
        $this->assertSame('*', $parse('*'));
        $this->assertSame(['10.0.0.0/8', '172.16.0.1'], $parse(' 10.0.0.0/8 , 172.16.0.1,'));
    }
}
