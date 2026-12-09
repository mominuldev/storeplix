<?php

declare(strict_types=1);

namespace Tests\Feature\LoadTest;

use App\Domain\Billing\Models\Subscription;
use App\Domain\Catalog\Models\Category;
use App\Domain\Catalog\Models\Product;
use App\Domain\FraudGuard\Models\FraudGuardSetting;
use App\Domain\Identity\Models\User;
use App\Domain\Inventory\Models\Inventory;
use App\Domain\LoadTest\Console\LoadShops;
use App\Domain\Orders\Models\Order;
use App\Domain\Stores\Models\Store;
use App\Domain\Stores\Models\StoreDomain;
use App\Domain\Tenancy\Models\Tenant;
use Illuminate\Foundation\Testing\RefreshDatabase;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\CommerceFixtures;
use Tests\TestCase;

/**
 * PHASE-9C §5.1 (S386): load:seed / load:clean refuse every unsafe setup; the seeded shops are live, published, Growth,
 * COD, stocked and reachable on load-NN.localhost (a real storefront checkout works); re-seeding is idempotent;
 * load:clean deletes only tenants with the seeder's own marker.
 */
#[Group('scale')]
#[Group('security')]
class LoadCommandsTest extends TestCase
{
    use CommerceFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        config(['loadtest.enabled' => true, 'sms.driver' => 'fake', 'mail.default' => 'array', 'couriers.fake' => true, 'payments.fake' => true]);
    }

    protected function host(Store $store): string
    {
        return $store->slug.'.localhost';
    }

    public function test_every_unsafe_setup_is_refused(): void
    {
        $cases = [
            'disabled' => ['loadtest.enabled' => false],
            'sms' => ['sms.driver' => 'revesms'],
            'mail' => ['mail.default' => 'smtp'],
            'couriers' => ['couriers.fake' => false],
            'payments' => ['payments.fake' => false],
        ];
        foreach ($cases as $why => $override) {
            config($override);
            foreach (['load:seed', 'load:clean'] as $command) {
                $this->artisan($command, $command === 'load:seed' ? ['--shops' => 1, '--products' => 1] : [])->assertFailed();
            }
            config(['loadtest.enabled' => true, 'sms.driver' => 'fake', 'mail.default' => 'array', 'couriers.fake' => true, 'payments.fake' => true]);
        }
        $this->app['env'] = 'production';
        config(['app.env' => 'production']);
        try {
            $this->artisan('load:seed', ['--shops' => 1, '--products' => 1])->expectsOutputToContain('never run in production')->assertFailed();
            $this->artisan('load:clean')->assertFailed();
        } finally {
            $this->app['env'] = 'testing';
            config(['app.env' => 'testing']);
        }
        $this->artisan('load:seed', ['--shops' => 0])->assertExitCode(2);
        $this->artisan('load:seed', ['--shops' => 51])->assertExitCode(2);
        $this->artisan('load:seed', ['--products' => 'x'])->assertExitCode(2);
        $this->assertSame(0, Tenant::query()->count());
    }

    public function test_seed_is_live_idempotent_and_checkout_works_and_clean_removes_only_its_own(): void
    {
        $this->artisan('load:seed', ['--shops' => 2, '--products' => 4])->assertSuccessful();
        $stores = Store::withoutTenancy()->whereIn('slug', ['load-01', 'load-02'])->orderBy('slug')->get();
        $this->assertCount(2, $stores);

        foreach ($stores as $i => $store) {
            $n = $i + 1;
            $this->assertSame(Store::STATUS_ACTIVE, $store->status);
            $this->assertNotNull($store->published_at);
            $this->assertSame('Load Shop 0'.$n, $store->name);
            $this->inTenant($store->tenant_id, function () use ($store, $n) {
                $this->assertSame(LoadShops::host($n), StoreDomain::query()->where('store_id', $store->id)->where('is_primary', true)->value('hostname'));
                $this->assertSame(4, Product::query()->where('store_id', $store->id)->where('status', 'active')->count());
                $this->assertSame(2, Category::query()->where('store_id', $store->id)->whereIn('slug', array_keys(LoadShops::CATEGORIES))->count());
                $this->assertSame([100000], Inventory::query()->where('store_id', $store->id)->pluck('on_hand')->unique()->values()->all());
                $this->assertSame('growth', Subscription::query()->with('plan')->firstOrFail()->plan->code);
                $guard = FraudGuardSetting::query()->where('store_id', $store->id)->firstOrFail();
                $this->assertFalse((bool) $guard->otp_enabled);
                $this->assertFalse((bool) $guard->advance_enabled);
            });
            $tenant = Tenant::query()->findOrFail($store->tenant_id);
            $this->assertTrue(LoadShops::ownsTenant($tenant));
        }

        // A real storefront COD checkout on the load host.
        $store = $stores[0];
        $variant = $this->inTenant($store->tenant_id, fn () => Product::query()->where('store_id', $store->id)->where('slug', 'load-product-001')->firstOrFail()->variants()->value('id'));
        $this->sf($store, 'GET', '/products/load-product-001')->assertOk();
        $this->sf($store, 'GET', '/categories/load-cat-b')->assertOk();
        $this->assertContains('load-product-001', array_column($this->sf($store, 'GET', '/products?category=load-cat-b')->assertOk()->json('data'), 'slug'));
        $this->placeOrder($store, (string) $variant, 2);
        $this->assertSame(1, $this->inTenant($store->tenant_id, fn () => Order::query()->where('store_id', $store->id)->count()));

        // Idempotent: nothing new, stock left alone (still above half).
        $this->artisan('load:seed', ['--shops' => 2, '--products' => 4])->assertSuccessful();
        $this->assertSame(2, Store::withoutTenancy()->where('slug', 'like', 'load-%')->count());
        $this->assertSame(8, Product::withoutTenancy()->count());

        // load:clean: never a tenant without the right marker, whatever its name.
        $impostor = Tenant::query()->create(['name' => 'Load test 07 [sp-load:'.str_repeat('a', 24).']']);
        $copied = Tenant::query()->create(['name' => 'placeholder']);
        $copied->forceFill(['name' => Tenant::query()->findOrFail($store->tenant_id)->name])->save(); // another id: wrong HMAC
        $this->artisan('load:clean')->assertSuccessful();
        $this->assertSame(0, Store::withoutTenancy()->where('slug', 'like', 'load-%')->count());
        $this->assertSame(0, Tenant::query()->whereIn('id', $stores->pluck('tenant_id'))->count());
        $this->assertSame(2, Tenant::query()->whereIn('id', [$impostor->id, $copied->id])->count());
        $this->assertSame(0, User::query()->where('email', 'like', 'load-%@load.storeplix.test')->count());
    }
}
