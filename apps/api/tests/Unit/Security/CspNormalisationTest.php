<?php

declare(strict_types=1);

namespace Tests\Unit\Security;

use App\Domain\Security\Csp\CspBlocked;
use App\Domain\Security\Csp\CspCatalog;
use App\Domain\Security\Csp\CspClassifier;
use App\Domain\Security\Csp\CspPageTemplates;
use App\Domain\Security\Csp\CspReportParser;
use App\Domain\Security\Csp\CspViolation;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Group;
use Tests\TestCase;

/**
 * PHASE-9D §2.5 / P9D-5 (S391): page templates (ids, slugs, codes and tokens never survive), blocked origin reduction,
 * directive allowlist, both report formats, the 20-item cap and the class pill.
 */
#[Group('security')]
#[Group('csp')]
class CspNormalisationTest extends TestCase
{
    /** @return array<string, array{string, string, string}> */
    public static function pages(): array
    {
        return [
            'sf home' => ['storefront', 'https://shop.example.com/', '/'],
            'sf home no slash' => ['storefront', 'https://shop.example.com', '/'],
            'sf product slug' => ['storefront', 'https://a.storeplix.test/products/red-saree-01?utm=x#top', '/products/[slug]'],
            'sf collection' => ['storefront', 'https://a.storeplix.test/c/summer', '/c/[slug]'],
            'sf pay token' => ['storefront', 'https://a.storeplix.test/pay/7f3c9e1d2b4a6c8e0f1a3b5c7d9e1f2a', '/pay/[token]'],
            'sf pay result literal' => ['storefront', 'https://a.storeplix.test/pay/result?payment=01J0000000000000000000000', '/pay/result'],
            'sf thank you' => ['storefront', 'https://a.storeplix.test/checkout/thank-you?order=01HX&token=secret', '/checkout/thank-you'],
            'sf trailing slash' => ['storefront', 'https://a.storeplix.test/cart/', '/cart'],
            'sf discount code' => ['storefront', 'https://a.storeplix.test/discount/EID50', '/discount/[code]'],
            'sf unsubscribe' => ['storefront', 'https://a.storeplix.test/u/abcDEF123/one-click', '/u/[code]/one-click'],
            'sf bangla slug' => ['storefront', 'https://a.storeplix.test/products/%E0%A6%B6%E0%A6%BE%E0%A6%A1%E0%A6%BC%E0%A6%BF', '/products/[slug]'],
            'sf unknown' => ['storefront', 'https://a.storeplix.test/orders/01HX0000000000000000000000', 'other'],
            'sf too deep' => ['storefront', 'https://a.storeplix.test/a/b/c/d/e/f/g/h/i', 'other'],
            'sf about blank' => ['storefront', 'about:blank', 'other'],
            'sf data doc' => ['storefront', 'data:text/html,<script>', 'other'],
            'sf javascript' => ['storefront', 'javascript:alert(1)', 'other'],
            'sf double slash folded' => ['storefront', 'https://a.storeplix.test//cart', '/cart'],
            'sf empty inner segment' => ['storefront', 'https://a.storeplix.test/products//x', 'other'],
            'sf path only' => ['storefront', '/products/x?y=1', '/products/[slug]'],
            'merchant order id' => ['merchant', 'https://app.storeplix.com/orders/01HX9Z8Y7W6V5T4S3R2Q1P0N9M', '/orders/:orderId'],
            'merchant literal wins' => ['merchant', 'https://app.storeplix.com/orders/new', '/orders/new'],
            'merchant fraud guard' => ['merchant', 'https://app.storeplix.com/orders/fraud-guard/log', '/orders/fraud-guard/log'],
            'merchant edit' => ['merchant', 'https://app.storeplix.com/orders/01HX/edit', '/orders/:orderId/edit'],
            'merchant reset token query' => ['merchant', 'https://app.storeplix.com/reset-password?token=abc&email=a@b.c', '/reset-password'],
            'merchant short code' => ['merchant', 'https://app.storeplix.com/s/Zx81Qa', '/s/:code'],
            'merchant settings child' => ['merchant', 'https://app.storeplix.com/settings/payments', '/settings/payments'],
            'merchant returns optional' => ['merchant', 'https://app.storeplix.com/returns/01HX', '/returns/:returnId'],
            'merchant unknown' => ['merchant', 'https://app.storeplix.com/customers/01HX/secret/x', 'other'],
            'admin merchant id' => ['admin', 'https://admin.storeplix.com/merchants/01HX', '/merchants/:id'],
            'admin incident' => ['admin', 'https://admin.storeplix.com/integration-health/incidents/01HX', '/integration-health/incidents/:id'],
            'admin backups literal' => ['admin', 'https://admin.storeplix.com/integration-health/backups', '/integration-health/backups'],
            'admin security' => ['admin', 'https://admin.storeplix.com/security', '/security'],
            'admin storefront path' => ['admin', 'https://admin.storeplix.com/products/x', 'other'],
            'unknown app' => ['nope', 'https://x.test/', 'other'],
        ];
    }

    #[DataProvider('pages')]
    public function test_page_templates(string $app, string $url, string $expected): void
    {
        $this->assertSame($expected, CspPageTemplates::template($app, $url));
    }

    public function test_every_table_entry_maps_to_itself_and_is_bounded(): void
    {
        foreach (CspCatalog::APPS as $app) {
            foreach (CspPageTemplates::table($app) as $entry) {
                $this->assertLessThanOrEqual(CspCatalog::PAGE_MAX, strlen($entry));
                $this->assertStringNotContainsString('|', $entry);
                $concrete = preg_replace(['/\[[a-z]+\]/i', '/:[a-z]+/i'], 'x1', $entry);
                $result = CspPageTemplates::template($app, 'https://h.test'.$concrete);
                // a concrete path lands on its own entry, or on a literal sibling that is more specific
                $this->assertNotSame('other', $result, "{$app} {$entry}");
            }
        }
    }

    public function test_templates_never_carry_the_concrete_values(): void
    {
        $secrets = ['7f3c9e1d2b4a6c8e', '01HX9Z8Y7W6V5T4S3R2Q1P0N9M', 'EID50', 'a@b.c', 'secret'];
        foreach (self::pages() as [$app, $url]) {
            $template = CspPageTemplates::template($app, $url);
            foreach ($secrets as $s) {
                $this->assertStringNotContainsString($s, $template);
            }
        }
    }

    /** @return array<string, array{string|null, string|null, string}> */
    public static function blocked(): array
    {
        return [
            'inline' => ['inline', null, 'inline'],
            'eval' => ['eval', null, 'eval'],
            'wasm' => ['wasm-eval', null, 'wasm-eval'],
            'tt sink' => ['trusted-types-sink', null, 'trusted-types-sink'],
            'data kw' => ['data', null, 'data'],
            'data url' => ['data:image/png;base64,AAAA', null, 'data'],
            'blob url' => ['blob:https://a.test/0f3e-11', null, 'blob'],
            'https path stripped' => ['https://Connect.Facebook.net/en_US/fbevents.js?id=123#x', null, 'https://connect.facebook.net'],
            'userinfo stripped' => ['https://user:pass@evil.example.com:8443/p?q', null, 'https://evil.example.com:8443'],
            'default port dropped' => ['https://cdn.example.com:443/x', null, 'https://cdn.example.com'],
            'wss' => ['wss://rt.example.com/socket', null, 'wss://rt.example.com'],
            'ipv4' => ['http://203.0.113.7:8080/x', null, 'http://203.0.113.7:8080'],
            'ipv6' => ['http://[2001:db8::1]/x', null, 'http://[2001:db8::1]'],
            'same origin self' => ['https://shop.example.com/assets/x.js', 'https://shop.example.com/products/a', 'self'],
            'same host other port not self' => ['https://shop.example.com:8443/x.js', 'https://shop.example.com/', 'https://shop.example.com:8443'],
            'chrome ext' => ['chrome-extension://abcdefghijklmnop/inject.js', null, 'extension'],
            'moz ext' => ['moz-extension://1234-5678/x.js', null, 'extension'],
            'safari ext' => ['safari-web-extension://ABCD/x.js', null, 'extension'],
            'ms ext' => ['ms-browser-extension://x/y', null, 'extension'],
            'about' => ['about', null, 'other'],
            'ftp' => ['ftp://files.example.com/x', null, 'other'],
            'bad host' => ['https://exa_mple.com/x', null, 'other'],
            'too long host' => ['https://'.str_repeat('a', 60).'.'.str_repeat('b', 60).'.'.str_repeat('c', 60).'.'.str_repeat('d', 60).'.'.str_repeat('e', 60).'.com/', null, 'other'],
            'wildcard' => ['https://*.example.com', null, 'other'],
            'empty' => ['', null, 'other'],
            'null' => [null, null, 'other'],
            'scheme only' => ['https', null, 'other'],
        ];
    }

    #[DataProvider('blocked')]
    public function test_blocked_normalisation(?string $blocked, ?string $document, string $expected): void
    {
        $result = CspBlocked::normalise($blocked, $document);
        $this->assertSame($expected, $result);
        $this->assertLessThanOrEqual(CspCatalog::BLOCKED_MAX, strlen($result));
    }

    public function test_legacy_format_keeps_only_the_four_values(): void
    {
        $body = json_encode(['csp-report' => [
            'document-uri' => 'https://app.storeplix.com/orders/01HX9Z8Y7W6V5T4S3R2Q1P0N9M?token=abc',
            'referrer' => 'https://app.storeplix.com/login?email=a@b.c',
            'violated-directive' => 'script-src-elem',
            'effective-directive' => 'script-src-elem',
            'original-policy' => "script-src 'self'",
            'disposition' => 'report',
            'blocked-uri' => 'https://evil.example.com/x.js?session=1',
            'line-number' => 10, 'source-file' => 'https://app.storeplix.com/x.js', 'status-code' => 200,
            'script-sample' => 'alert(document.cookie) 01712345678',
        ]]);
        $parsed = CspReportParser::parse('merchant', (string) $body);

        $this->assertSame([], $parsed['dropped']);
        $this->assertCount(1, $parsed['violations']);
        $v = $parsed['violations'][0];
        $this->assertSame('merchant|report|script-src-elem|https://evil.example.com|/orders/:orderId', $v->field());
    }

    public function test_legacy_violated_directive_fallback_and_unknown_directive(): void
    {
        $v = CspReportParser::parse('admin', (string) json_encode(['csp-report' => ['violated-directive' => "img-src 'self' data:", 'blocked-uri' => 'inline', 'document-uri' => 'https://admin.storeplix.com/team']]))['violations'][0];
        $this->assertSame('admin|enforce|img-src|inline|/team', $v->field());

        $v = CspReportParser::parse('admin', (string) json_encode(['csp-report' => ['effective-directive' => 'prefetch-src', 'blocked-uri' => 'eval']]))['violations'][0];
        $this->assertSame('admin|enforce|other|eval|other', $v->field());
    }

    public function test_reporting_api_format_types_and_cap(): void
    {
        $item = fn (string $blocked) => ['type' => 'csp-violation', 'age' => 1, 'url' => 'https://a.storeplix.test/cart', 'user_agent' => 'UA',
            'body' => ['documentURL' => 'https://a.storeplix.test/pay/tok123', 'blockedURL' => $blocked, 'effectiveDirective' => 'connect-src',
                'disposition' => 'enforce', 'sample' => 'x', 'referrer' => 'https://ref.example/'], ];
        $items = [['type' => 'deprecation', 'body' => []], ...array_map(fn ($i) => $item('https://h'.$i.'.example.com/a'), range(1, 24))];
        $parsed = CspReportParser::parse('storefront', (string) json_encode($items));

        $this->assertSame(['not_csp' => 1, 'over_cap' => 5], $parsed['dropped']);
        $this->assertCount(19, $parsed['violations']);
        $this->assertSame('storefront|enforce|connect-src|https://h1.example.com|/pay/[token]', $parsed['violations'][0]->field());
    }

    public function test_unparseable_and_non_csp_bodies(): void
    {
        $this->assertSame(['unparseable' => 1], CspReportParser::parse('merchant', 'not json')['dropped']);
        $this->assertSame(['unparseable' => 1], CspReportParser::parse('merchant', '"string"')['dropped']);
        $this->assertSame(['not_csp' => 1], CspReportParser::parse('merchant', '{"foo":1}')['dropped']);
        $this->assertSame(['unparseable' => 1], CspReportParser::parse('merchant', str_repeat('[', 20).str_repeat(']', 20))['dropped']);
        $this->assertSame(['not_csp' => 1], CspReportParser::parse('merchant', '{"csp-report":"x"}')['dropped']);
        // wrong value types are ignored, not trusted
        $this->assertSame(['not_csp' => 1], CspReportParser::parse('merchant', (string) json_encode(['csp-report' => ['effective-directive' => ['x'], 'blocked-uri' => 5, 'document-uri' => true]]))['dropped']);
        $v = CspReportParser::parse('merchant', (string) json_encode(['csp-report' => ['effective-directive' => ['x'], 'blocked-uri' => 'eval', 'document-uri' => true]]))['violations'][0];
        $this->assertSame('merchant|enforce|other|eval|other', $v->field());
    }

    public function test_field_round_trip_and_rejection(): void
    {
        $v = new CspViolation('storefront', 'report', 'img-src', 'https://cdn.example.com', '/products/[slug]');
        $this->assertSame(['app' => 'storefront', 'disposition' => 'report', 'directive' => 'img-src', 'blocked' => 'https://cdn.example.com', 'page' => '/products/[slug]'], CspViolation::parseField($v->field()));
        $this->assertNull(CspViolation::parseField('tenant|enforce|img-src|x|/'));
        $this->assertNull(CspViolation::parseField('storefront|enforce|img-src|x'));
        $this->assertNull(CspViolation::parseField('storefront|enforce|nope|x|/'));
        $this->assertSame('storefront|report|other|other|other', $v->overflowField());
    }

    /** @return array<string, array{string, string, string, string}> */
    public static function classes(): array
    {
        return [
            'extension' => ['storefront', 'script-src-elem', 'extension', 'extension'],
            'inline script' => ['merchant', 'script-src', 'inline', 'investigate'],
            'eval attr' => ['admin', 'script-src-attr', 'eval', 'investigate'],
            'self script' => ['storefront', 'script-src-elem', 'self', 'investigate'],
            'platform origin script' => ['storefront', 'script-src', 'https://cdn.storeplix.test', 'investigate'],
            'third-party script' => ['storefront', 'script-src-elem', 'https://evil.example.com', 'review'],
            'merchant image' => ['storefront', 'img-src', 'https://images.example.com', 'content'],
            'platform image' => ['storefront', 'img-src', 'https://media.storeplix.test', 'review'],
            'spa image' => ['merchant', 'img-src', 'https://images.example.com', 'review'],
            'style inline' => ['storefront', 'style-src-elem', 'inline', 'review'],
        ];
    }

    #[DataProvider('classes')]
    public function test_classification(string $app, string $directive, string $blocked, string $expected): void
    {
        config(['storeplix.platform_domain' => 'storeplix.test']);
        $this->assertSame($expected, CspClassifier::classify($app, $directive, $blocked));
        $this->assertContains($expected, CspCatalog::CLASSES);
    }
}
