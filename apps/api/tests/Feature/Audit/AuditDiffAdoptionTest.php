<?php

declare(strict_types=1);

namespace Tests\Feature\Audit;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Tenancy\Models\AuditLog;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Routing\Middleware\ThrottleRequests;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Feature\Developer\ApiKeys\ApiKeyFixtures;
use Tests\Support\BillingFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\Support\StorefrontContent;
use Tests\TestCase;

/**
 * PHASE-9D §4.6 (P9D-21, S403): every adopting action, driven through its real endpoint, records `meta.diff` with the
 * allowlisted values, keeps its legacy keys, and no stored row holds an e-mail, phone, password, token or credential.
 */
#[Group('auditchain')]
#[Group('security')]
class AuditDiffAdoptionTest extends TestCase
{
    use ApiKeyFixtures, BillingFixtures, PlatformStaffFixtures, RefreshDatabase, StorefrontContent {
        ApiKeyFixtures::shop insteadof BillingFixtures;
        ApiKeyFixtures::member insteadof BillingFixtures;
        ApiKeyFixtures::api insteadof BillingFixtures;
        ApiKeyFixtures::simpleProduct insteadof BillingFixtures;
        ApiKeyFixtures::variableProduct insteadof BillingFixtures;
        ApiKeyFixtures::createProduct insteadof BillingFixtures;
        ApiKeyFixtures::productImage insteadof BillingFixtures;
        ApiKeyFixtures::assertStoreIsolation insteadof BillingFixtures;
    }

    private const BKASH = ['app_key' => 'appkey-sandbox-3f9a', 'app_secret' => 'super-secret-app-secret', 'username' => 'sandboxTokenizedUser02', 'password' => 'Sandbox-Pass-77'];

    private const STEADFAST = ['api_key' => 'sf-api-key-77aa', 'secret_key' => 'sf-secret-key-value'];

    private const ACTIONS = [
        'role.updated', 'staff.role_changed', 'admin.staff_role_changed', 'subscription.plan_changed', 'billing.period_extended',
        'domain.primary_changed', 'integration.connected', 'integration.updated', 'api_key.renamed', 'store.settings_updated',
    ];

    /** @var list<string> values that must never reach an audit row */
    private array $secrets = [];

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        $this->withoutMiddleware(ThrottleRequests::class);
        config(['admin.email_domains' => [], 'admin.ip_allowlist' => [], 'payments.fake' => true, 'couriers.fake' => true]);
    }

    private function row(string $action): AuditLog
    {
        return $this->platformQuery(AuditLog::class)->where('action', $action)->latest('id')->firstOrFail();
    }

    /** @param array<string, mixed> $body */
    private function admin(User $as, string $method, string $uri, array $body = [], array $headers = []): TestResponse
    {
        $this->app->forgetInstance('auth.driver');
        $this->unencryptedCookies = [];

        return $this->flushHeaders()->asAdminSurface()->withHeaders($this->adminHeaders($as) + ['Sec-Fetch-Site' => 'same-origin'] + $headers)
            ->json($method, $uri, $body);
    }

    /** S403: no row of an adopting action stores an e-mail, a phone, a password, a token or a credential value. */
    private function assertNoSecretsStored(): void
    {
        $rows = $this->platformQuery(AuditLog::class)->whereIn('action', self::ACTIONS)->get();
        foreach ($rows as $row) {
            $json = json_encode($row->meta, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
            $this->assertDoesNotMatchRegularExpression('/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/', $json, "{$row->action}: e-mail");
            $this->assertDoesNotMatchRegularExpression('/(?:\+?88)?01[3-9]\d{8}/', $json, "{$row->action}: phone");
            foreach ($this->secrets as $secret) {
                $this->assertStringNotContainsString($secret, $json, "{$row->action}: {$secret}");
            }
        }
    }

    public function test_role_update_and_staff_role_change(): void
    {
        [, $tenant, , $h] = $this->growthShop();
        $role = $this->customRole($h, 'Packer', ['shipments.manage', 'orders.view']);
        $this->call2($h, 'PATCH', "/api/v1/roles/{$role}", [
            'revision' => 1, 'name' => 'Packers', 'description' => 'Warehouse, call 01711223344 or ops@packers.example', 'permissions' => ['shipments.manage', 'shipments.cancel'],
        ])->assertOk();
        $this->secrets[] = 'Warehouse';
        $this->secrets[] = '01711223344';
        $this->secrets[] = 'ops@packers.example';

        $meta = $this->row('role.updated')->meta;
        $this->assertSame(['added' => ['shipments.cancel'], 'removed' => ['orders.view']], $meta['changes']['permissions']);
        // S403: the description is recorded by name only, in the legacy changes and in the diff.
        $this->assertSame(['changed' => true], $meta['changes']['description']);
        $this->assertStringNotContainsString('Warehouse', (string) json_encode($meta));
        $this->assertSame([
            'description' => ['redacted' => true],
            'name' => ['before' => 'Packer', 'after' => 'Packers'],
            'permissions.orders.view' => ['before' => true, 'after' => false],
            'permissions.shipments.cancel' => ['before' => false, 'after' => true],
        ], $meta['diff']);

        [$user, , $membership] = $this->memberWithRole($tenant, $role);
        $this->secrets[] = (string) $user->email;
        $this->call2($h, 'PATCH', "/api/v1/staff/{$membership->id}", ['role' => 'admin'])->assertOk();
        $meta = $this->row('staff.role_changed')->meta;
        $this->assertSame(['role' => ['from' => 'Packers', 'to' => 'Manager']], $meta['changes']);
        $this->assertSame(['before' => 'Packers', 'after' => 'Manager'], $meta['diff']['role']);
        $this->assertSame(['before' => $role, 'after' => $meta['role_id']['to']], $meta['diff']['role_id']);
        $this->assertNoSecretsStored();
    }

    public function test_platform_staff_role_change(): void
    {
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $target = $this->staffUser(PlatformRole::Support);
        $this->secrets[] = (string) $target->email;
        $this->admin($sa, 'PATCH', "/api/v1/admin/team/members/{$target->id}", ['role' => 'billing', 'reason' => 'Moves to finance'])->assertOk();

        $meta = $this->row('admin.staff_role_changed')->meta;
        $this->assertSame(['support', 'billing', 'Moves to finance'], [$meta['from'], $meta['to'], $meta['reason']]);
        $this->assertSame(['platform_role' => ['before' => 'support', 'after' => 'billing']], $meta['diff']);
        $this->assertNoSecretsStored();
    }

    public function test_admin_plan_change_and_extend(): void
    {
        $this->freezeSecond();
        $staff = $this->staffUser(PlatformRole::Billing);
        [, $tenant] = $this->shop();
        $trialEnd = $this->subscriptionOf($tenant)->trial_ends_at;
        $this->admin($staff, 'POST', "/api/v1/admin/tenants/{$tenant->id}/subscription/extend", ['days' => 7, 'reason' => 'Support case'])->assertOk();

        $meta = $this->row('billing.period_extended')->meta;
        $this->assertSame([7, 'Support case'], [$meta['days'], $meta['reason']]);
        $this->assertSame(['before' => $trialEnd->toIso8601ZuluString(), 'after' => $trialEnd->copy()->addDays(7)->toIso8601ZuluString()], $meta['diff']['trial_ends_at']);

        $this->admin($staff, 'POST', "/api/v1/admin/tenants/{$tenant->id}/billing/change-plan",
            ['plan_code' => 'growth', 'interval' => 'month', 'effective' => 'now', 'reason' => 'Partner deal', 'notify' => false],
            ['Idempotency-Key' => (string) Str::ulid()])->assertOk();
        $meta = $this->row('subscription.plan_changed')->meta;
        $this->assertSame(['growth', 'comp'], [$meta['to'], $meta['kind']]);
        $this->assertSame(['before' => $meta['from'], 'after' => 'growth'], $meta['diff']['plan']);
        $this->assertSame('active', $meta['diff']['status']['after']);
        $this->assertSame($this->subscriptionOf($tenant)->current_period_end->toIso8601ZuluString(), $meta['diff']['current_period_end']['after']);
        $this->assertNoSecretsStored();
    }

    public function test_domain_primary_change_and_fallback_on_remove(): void
    {
        [, $tenant, $store, $h] = $this->domainShop();
        $platform = $this->api($h, 'GET', $this->domainsUrl($store))->json('data.0.hostname');
        $row = $this->activeDomain($h, $tenant, $store, 'shop.acme.com');
        $this->api($h, 'POST', $this->domainsUrl($store, '/'.$row->id.'/primary'))->assertOk();

        $meta = $this->row('domain.primary_changed')->meta;
        $this->assertSame([$platform, 'shop.acme.com', 'merchant'], [$meta['from'], $meta['to'], $meta['reason']]);
        $this->assertSame(['primary' => ['before' => $platform, 'after' => 'shop.acme.com']], $meta['diff']);

        $this->api($h, 'DELETE', $this->domainsUrl($store, '/'.$row->id))->assertNoContent();
        $meta = $this->row('domain.primary_changed')->meta;
        $this->assertSame('removed', $meta['reason']);
        $this->assertSame(['primary' => ['before' => 'shop.acme.com', 'after' => $platform]], $meta['diff']);
        $this->assertNoSecretsStored();
    }

    public function test_payment_gateway_connect_and_update(): void
    {
        $this->secrets = [...$this->secrets, ...array_values(self::BKASH)];
        config(['payments.providers.bkash.base_urls.live' => 'https://tokenized.pay.bka.sh/v1.2.0-beta']);
        [, , $store, $h] = $this->liveShop();
        $url = "/api/v1/stores/{$store->id}/payment-gateways/bkash";
        $this->api($h, 'PUT', $url, ['mode' => 'sandbox', 'credentials' => self::BKASH])->assertOk();
        $this->assertSame(['credentials' => ['redacted' => true], 'mode' => ['before' => null, 'after' => 'sandbox']], $this->row('integration.connected')->meta['diff']);

        $this->api($h, 'PUT', $url, ['mode' => 'live', 'credentials' => ['app_key' => 'appkey-live-0001'] + self::BKASH])->assertOk();
        $this->secrets[] = 'appkey-live-0001';
        $meta = $this->row('integration.connected')->meta;
        $this->assertTrue($meta['replaced']);
        $this->assertSame(['credentials' => ['redacted' => true], 'mode' => ['before' => 'sandbox', 'after' => 'live']], $meta['diff']);

        $this->api($h, 'PATCH', $url, ['revision' => 2, 'enabled' => true, 'is_default' => true])->assertOk();
        $meta = $this->row('integration.updated')->meta;
        $this->assertSame([true, true], [$meta['enabled'], $meta['is_default']]);
        $this->assertSame(['enabled' => ['before' => false, 'after' => true], 'is_default' => ['before' => false, 'after' => true]], $meta['diff']);
        $this->assertNoSecretsStored();
    }

    public function test_courier_connect_update_and_webhook_secret_rotation(): void
    {
        $this->secrets = [...$this->secrets, ...array_values(self::STEADFAST)];
        [, , $store, $h] = $this->liveShop();
        $url = "/api/v1/stores/{$store->id}/couriers/steadfast";
        $secret = $this->api($h, 'PUT', $url, ['mode' => 'live', 'credentials' => self::STEADFAST])->assertOk()->json('meta.webhook_secret');
        $this->secrets[] = (string) $secret;
        $this->assertSame([
            'credentials' => ['redacted' => true], 'is_default' => ['before' => null, 'after' => true], 'mode' => ['before' => null, 'after' => 'live'],
        ], $this->row('integration.connected')->meta['diff']);

        $this->api($h, 'PATCH', $url, ['revision' => 1, 'is_default' => false])->assertOk();
        $meta = $this->row('integration.updated')->meta;
        $this->assertSame(['is_default'], $meta['changed']);
        $this->assertSame(['is_default' => ['before' => true, 'after' => false]], $meta['diff']);

        $rotated = $this->api($h, 'POST', $url.'/webhook-secret')->assertOk()->json('data.webhook_secret');
        $this->secrets[] = (string) $rotated;
        $meta = $this->row('integration.updated')->meta;
        $this->assertSame(['webhook_secret'], $meta['changed']);
        $this->assertSame(['webhook_secret' => ['redacted' => true]], $meta['diff']);
        $this->assertNoSecretsStored();
    }

    public function test_api_key_rename(): void
    {
        [, , , $h] = $this->devShop();
        [$id, $plain] = $this->createKey($h, ['orders:read']);
        $this->secrets[] = $plain;
        $this->api($h, 'PATCH', "/api/v1/api-keys/{$id}", ['name' => 'Accounting'])->assertOk();

        $meta = $this->row('api_key.renamed')->meta;
        $this->assertSame(['Zapier', 'Accounting'], [$meta['from'], $meta['to']]);
        $this->assertSame(['name' => ['before' => 'Zapier', 'after' => 'Accounting']], $meta['diff']);
        $this->assertNoSecretsStored();
    }

    public function test_store_settings_values_except_contact_address_and_social(): void
    {
        [, , $store, $h] = $this->liveShop();
        $this->api($h, 'PATCH', "/api/v1/stores/{$store->id}/settings", [
            'identity' => ['name' => 'Rahim Fashion'],
            'contact' => ['phone' => '01712345678', 'email' => 'owner@rahim.com.bd', 'support_hours' => '10am–8pm'],
            'social' => ['facebook' => 'https://www.facebook.com/rahim'],
            'address' => ['street' => 'House 12, Road 5', 'postcode' => '1212'],
            'seo' => ['hide_from_search' => true],
        ])->assertOk();
        $this->secrets = [...$this->secrets, 'facebook.com/rahim', 'House 12', '1712345678'];

        $meta = $this->row('store.settings_updated')->meta;
        $this->assertContains('contact.phone', $meta['changes']);
        $diff = $meta['diff'];
        $this->assertSame('Rahim Fashion', $diff['identity.name']['after']);
        $this->assertSame(['before' => null, 'after' => '10am–8pm'], $diff['contact.support_hours']);
        $this->assertSame(['before' => false, 'after' => true], $diff['seo.hide_from_search']);
        foreach (['contact.phone', 'contact.email', 'social.facebook', 'address.street', 'address.postcode'] as $key) {
            $this->assertSame(['redacted' => true], $diff[$key], $key);
        }
        $this->assertNoSecretsStored();
    }

    public function test_an_e_mail_typed_into_an_allowlisted_value_is_masked(): void
    {
        [, , $store, $h] = $this->liveShop();
        $this->api($h, 'PATCH', "/api/v1/stores/{$store->id}/settings", ['seo' => ['title' => 'Order via sales@rahim.com.bd or 01812345678']])->assertOk();

        $after = (string) $this->row('store.settings_updated')->meta['diff']['seo.title']['after'];
        $this->assertStringContainsString('[email]', $after);
        $this->assertStringNotContainsString('01812345678', $after);
        $this->assertNoSecretsStored();
    }
}
