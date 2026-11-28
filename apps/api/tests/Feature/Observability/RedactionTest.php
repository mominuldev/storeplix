<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Sms\Drivers\RevesmsGateway;
use App\Domain\Sms\SmsSendFailed;
use App\Support\Observability\Redactor;
use App\Support\Observability\SentryScrubber;
use Illuminate\Support\Facades\Context;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Sentry\Breadcrumb;
use Sentry\Event;
use Sentry\ExceptionDataBag;
use Sentry\UserDataBag;
use Tests\Support\ObservabilityFixtures;
use Tests\TestCase;

/**
 * PHASE-9A P9A-8, S350: the redaction vectors (every key and suffix, Bearer/Basic, Sanctum token, sp_live_, JWT, secret
 * query params, Luhn card, BD phone) for the Monolog path and Sentry `before_send`; a failing payment driver's message;
 * an SMS send never logs the body or the full number.
 */
#[Group('observability')]
#[Group('security')]
class RedactionTest extends TestCase
{
    use ObservabilityFixtures;

    private const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

    public function test_every_listed_key_and_suffix_is_redacted(): void
    {
        $input = [];
        foreach (Redactor::KEYS as $key) {
            $input[$key] = 'value-of-'.$key;
        }
        foreach (['webhook_secret', 'smtp_password', 'sp_session_token', 'merchant_private_key', 'gateway_api_key'] as $key) {
            $input[$key] = 'value-of-'.$key;
        }
        $input['X-Storefront-Key'] = 'sf-key-value';
        $input['Authorization'] = 'Bearer abc';
        $out = Redactor::redact($input);
        foreach ($input as $key => $value) {
            $this->assertSame(Redactor::REDACTED, $out[$key], $key);
        }
        $this->assertSame('kept', Redactor::redact(['name' => 'kept'])['name']);
    }

    /** @return array<string, array{0: string, 1: string, 2: string}> input, must-not-contain, must-contain */
    public static function textVectors(): array
    {
        return [
            'bearer' => ['Authorization: Bearer abcDEF123.456-xyz', 'abcDEF123', 'Bearer [redacted]'],
            'basic' => ['basic dXNlcjpwYXNz in header', 'dXNlcjpwYXNz', 'basic [redacted]'],
            'sanctum' => ['token 12|'.str_repeat('a1B2', 12).' used', str_repeat('a1B2', 12), '[redacted]'],
            'sp_live key' => ['key sp_live_ABCDEFGHIJKLMNOPQRST rejected', 'sp_live_ABCDEFGHIJKLMNOPQRST', '[redacted]'],
            'sp_test key' => ['key sp_test_ABCDEFGHIJKLMNOPQRST', 'sp_test_ABCDEFGHIJKLMNOPQRST', '[redacted]'],
            'jwt' => ['id_token '.self::JWT.' end', 'dozjgNryP4J3jVmNHl0w5N', '[redacted]'],
            'query token' => ['GET https://x.test/cb?token=s3cr3t&page=2', 's3cr3t', 'token=[redacted]&page=2'],
            'query signature' => ['https://x.test/?signature=abc123def&code=9876', 'abc123def', 'signature=[redacted]'],
            'query code' => ['https://x.test/?code=9876&state=1', '9876', 'code=[redacted]'],
            'query otp + password' => ['/verify?otp=482913&password=hunter2', 'hunter2', 'otp=[redacted]'],
            'luhn card' => ['card 4111 1111 1111 1111 declined', '4111 1111 1111 1111', 'card [redacted] declined'],
            'luhn card plain' => ['pan=5555555555554444', '5555555555554444', '[redacted]'],
            'bd phone' => ['call 01712345678 now', '01712345678', '017******78'],
            'bd phone intl' => ['to +8801812345678', '8801812345678', '+88018******78'],
        ];
    }

    #[DataProvider('textVectors')]
    public function test_value_patterns_are_redacted_inside_strings(string $input, string $secret, string $expected): void
    {
        $out = Redactor::redactText($input);
        $this->assertStringNotContainsString($secret, $out);
        $this->assertStringContainsString($expected, $out);
    }

    public function test_non_secrets_survive(): void
    {
        $this->assertSame('order 1767225600123 at 2026-11-28', Redactor::redactText('order 1767225600123 at 2026-11-28'), 'epoch ms (not Luhn) stays');
        $this->assertSame('ref 4111111111111112', Redactor::redactText('ref 4111111111111112'), 'non-Luhn 16 digits stay');
        $this->assertSame('017', Redactor::redactText('017'));
        $this->assertSame(['phone' => '017******78', 'mobile' => '880********78'], Redactor::redact(['phone' => '01712345678', 'mobile' => 8801712345678]));
    }

    public function test_monolog_lines_are_redacted_including_exception_messages(): void
    {
        $file = $this->captureJsonLog();
        Log::error('bkash.grant_failed', [
            'exception' => new RuntimeException('Grant failed: id_token='.self::JWT.' Authorization: Bearer live-token-123 card 4111111111111111'),
            'request' => ['app_secret' => 'bkash-secret', 'username' => 'merchant', 'customer_phone' => '01712345678'],
            'url' => 'https://tokenized.sandbox.bka.sh/v2/checkout?token=abc999',
        ]);
        $raw = (string) file_get_contents($file);
        foreach ([self::JWT, 'live-token-123', '4111111111111111', 'bkash-secret', '01712345678', 'abc999'] as $secret) {
            $this->assertStringNotContainsString($secret, $raw, $secret);
        }
        $line = $this->logLines($file)[0];
        $this->assertSame('merchant', $line['context']['request']['username']);
        $this->assertSame(RuntimeException::class, $line['context']['exception']['class']);
        $this->assertNotEmpty($line['context']['exception']['trace']);
    }

    public function test_an_sms_send_never_logs_the_body_or_the_full_number(): void
    {
        $file = $this->captureJsonLog();
        $gateway = new RevesmsGateway(['base_url' => 'https://smpp.revesms.test:7790/', 'api_key' => 'API-KEY-XYZ', 'secret_key' => 'SECRET-KEY-XYZ',
            'caller_id' => 'StorePlix', 'timeout' => 10, 'retries' => 0]);
        Http::fake(['*' => Http::sequence()
            ->push(['Status' => '0', 'Message_ID' => 1])
            ->push(['Status' => '109', 'Text' => 'Rejected for 8801711223344'])
            ->push('oops 8801711223344 SECRET-KEY-XYZ', 500)]);
        $gateway->send('8801711223344', 'Your Store Plix code is 482913');
        foreach ([1, 2] as $ignored) {
            try {
                $gateway->send('8801711223344', 'Your Store Plix code is 482913');
            } catch (SmsSendFailed) {
            }
        }
        $raw = (string) file_get_contents($file);
        $this->assertStringNotContainsString('482913', $raw);
        $this->assertStringNotContainsString('8801711223344', $raw);
        $this->assertStringNotContainsString('SECRET-KEY-XYZ', $raw);
        $this->assertStringNotContainsString('API-KEY-XYZ', $raw);
    }

    public function test_sentry_before_send_scrubs_the_event(): void
    {
        Context::add(['request_id' => 'sentry-req-0001', 'tenant_id' => 'tenant-1', 'store_id' => 'store-1', 'user_id' => 'user-1']);
        $event = Event::createEvent();
        $event->setRequest(['method' => 'POST', 'url' => 'https://api.test/api/v1/auth/login?token=abc', 'data' => ['password' => 'x'],
            'cookies' => ['sp_session' => 'c'], 'headers' => ['authorization' => 'Bearer t'], 'env' => ['SERVER' => 'x']]);
        $event->setUser(UserDataBag::createFromArray(['id' => 'user-1', 'email' => 'owner@shop.test', 'ip_address' => '1.2.3.4']));
        $event->setExtra(['payload' => ['api_secret' => 's', 'note' => 'call 01712345678']]);
        $event->setMessage('Failed with Bearer abcdef123456');
        $event->setExceptions([new ExceptionDataBag(new RuntimeException('card 4111111111111111 for 01812345678'))]);
        $event->setBreadcrumb([
            new Breadcrumb('info', 'http', 'http', 'GET https://x.test/?signature=sig123', ['url' => 'https://x.test/?signature=sig123', 'body' => 'secret body']),
            new Breadcrumb('info', 'default', 'db.sql.query', 'select * from users where email = ?'),
        ]);

        $out = SentryScrubber::beforeSend($event);
        $this->assertNotNull($out);
        $this->assertSame(['method' => 'POST', 'url' => 'https://api.test/api/v1/auth/login'], $out->getRequest());
        $this->assertSame('user-1', $out->getUser()?->getId());
        $this->assertNull($out->getUser()?->getEmail());
        $this->assertNull($out->getUser()?->getIpAddress());
        $tags = $out->getTags();
        $this->assertSame('sentry-req-0001', $tags['request_id']);
        $this->assertSame('tenant-1', $tags['tenant_id']);
        $this->assertSame('store-1', $tags['store_id']);
        $this->assertSame('api', $tags['surface']);
        $json = json_encode([$out->getExtra(), $out->getMessage(), $out->getExceptions()[0]->getValue(),
            array_map(fn (Breadcrumb $b) => [$b->getMessage(), $b->getMetadata()], $out->getBreadcrumbs())]) ?: '';
        foreach (['01712345678', 'abcdef123456', '4111111111111111', '01812345678', 'sig123', 'secret body'] as $secret) {
            $this->assertStringNotContainsString($secret, $json, $secret);
        }
        $this->assertSame(Redactor::REDACTED, $out->getExtra()['payload']['api_secret']);
        $this->assertCount(1, $out->getBreadcrumbs(), 'SQL breadcrumbs are dropped');
    }

    public function test_sentry_uses_only_safe_settings(): void
    {
        $this->assertFalse((bool) config('sentry.send_default_pii'));
        $this->assertEquals(0, config('sentry.traces_sample_rate'));
        $this->assertFalse((bool) config('sentry.breadcrumbs.sql_queries'));
        $this->assertFalse((bool) config('sentry.breadcrumbs.sql_bindings'));
        $this->assertSame([SentryScrubber::class, 'beforeSend'], config('sentry.before_send'));
        $this->assertNull(config('sentry.dsn'));
    }
}
