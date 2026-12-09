<?php

declare(strict_types=1);

namespace App\Domain\LoadTest\Console;

use App\Domain\Billing\Models\Plan;
use App\Domain\Billing\Models\Subscription;
use App\Domain\Billing\Ops\CompPlanChange;
use App\Domain\Billing\Ops\OpsActor;
use App\Domain\Catalog\CategoryService;
use App\Domain\Catalog\Models\Category;
use App\Domain\Catalog\Models\Product;
use App\Domain\Catalog\ProductPayloadValidator;
use App\Domain\Catalog\ProductService;
use App\Domain\Domains\DomainService;
use App\Domain\FraudGuard\GuardSettings;
use App\Domain\Identity\Models\User;
use App\Domain\Inventory\InventoryService;
use App\Domain\Inventory\Models\Inventory;
use App\Domain\Shipping\ShippingService;
use App\Domain\Stores\Models\Store;
use App\Domain\Stores\Models\StoreDomain;
use App\Domain\Stores\Models\StoreSetting;
use App\Domain\Stores\Revalidation\StorefrontRevalidation;
use App\Domain\Stores\Services\LaunchChecklist;
use App\Domain\Stores\Services\StoreProvisioner;
use App\Domain\Tenancy\Models\Tenant;
use App\Domain\Tenancy\Models\TenantUser;
use App\Domain\Tenancy\Support\PlatformDb;
use App\Domain\Tenancy\TenantContext;
use Illuminate\Support\Str;

/**
 * PHASE-9C §5.1: the load-test shops, through the domain Actions (provisioning, catalog, shipping, launch checklist,
 * domains, fraud guard, ops plan change, inventory). Idempotent: a re-run completes what is missing and tops stock up.
 *
 * Shop NN (01 …): tenant "Load test NN [sp-load:<marker>]", owner load-NN@load.storeplix.test (random password, never
 * printed), store "Load Shop NN" / slug `load-NN`, primary host `load-NN.localhost` (+ the platform host), active and
 * published, Growth plan (no monthly order cap), COD on, default delivery zones, contact phone, fake-order guard on but
 * with OTP and advance payment off (synthetic checkouts need neither), categories `load-cat-a` / `load-cat-b` with the
 * products split between them, products `load-product-001` … (one variant, ৳ 500–2,450, `stock_per_variant` on hand).
 *
 * The marker is an HMAC of the tenant id with APP_KEY: load:clean deletes a tenant only when its name carries the
 * marker computed for its own id, never by name alone.
 */
final class LoadShops
{
    public const CATEGORIES = ['load-cat-a' => 'Load Category A', 'load-cat-b' => 'Load Category B'];

    public function __construct(
        private readonly TenantContext $context,
        private readonly StoreProvisioner $provisioner,
        private readonly ProductService $products,
        private readonly CategoryService $categories,
        private readonly ShippingService $shipping,
        private readonly LaunchChecklist $launch,
        private readonly DomainService $domains,
        private readonly GuardSettings $guard,
        private readonly InventoryService $inventory,
        private readonly CompPlanChange $planChange,
    ) {}

    public static function number(int $i): string
    {
        return str_pad((string) $i, 2, '0', STR_PAD_LEFT);
    }

    public static function slug(int $i): string
    {
        return 'load-'.self::number($i);
    }

    public static function host(int $i): string
    {
        return self::slug($i).'.localhost';
    }

    public static function marker(string $tenantId): string
    {
        return substr(hash_hmac('sha256', 'storeplix-load-seed|'.strtolower($tenantId), (string) config('app.key')), 0, 24);
    }

    public static function tenantName(int $i, string $tenantId): string
    {
        return 'Load test '.self::number($i).' [sp-load:'.self::marker($tenantId).']';
    }

    /** True only for a tenant this seeder created (name carries the HMAC of its own id). */
    public static function ownsTenant(object $tenant): bool
    {
        return preg_match('/^Load test (\d{2}) \[sp-load:([0-9a-f]{24})\]$/', (string) $tenant->name, $m) === 1
            && hash_equals(self::marker((string) $tenant->id), $m[2]);
    }

    /** @return array{store: Store, created: bool, products: int} */
    public function seed(int $i, int $productCount): array
    {
        $slug = self::slug($i);
        $user = User::query()->firstOrCreate(['email' => $slug.'@load.storeplix.test'], [
            'name' => 'Load Merchant '.self::number($i), 'password' => Str::random(40),
            'email_verified_at' => now(), 'password_changed_at' => now(),
        ]);

        // cross-tenant: load seed (find this seeder's own store by slug)
        $store = Store::withoutTenancy()->where('slug', $slug)->first();
        $created = false;
        if ($store === null) {
            $tenant = Tenant::query()->create(['name' => 'Load test '.self::number($i).' [sp-load:pending]']);
            Tenant::query()->whereKey($tenant->id)->update(['name' => self::tenantName($i, (string) $tenant->id)]);
            $this->context->run($tenant, fn () => TenantUser::query()->firstOrCreate(
                ['tenant_id' => $tenant->id, 'user_id' => $user->id], ['role' => TenantUser::ROLE_OWNER, 'joined_at' => now()]));
            $store = $this->provisioner->provision($tenant->refresh(), [
                'name' => 'Load Shop '.self::number($i), 'slug' => $slug, 'status' => Store::STATUS_DRAFT,
                'country' => 'BD', 'currency' => 'BDT', 'business_categories' => ['fashion'], 'timezone' => 'Asia/Dhaka',
            ], extraPlatformHosts: [self::host($i)]);
            $created = true;
        } elseif (! self::ownsTenant(Tenant::query()->findOrFail($store->tenant_id))) {
            throw new \RuntimeException("Store {$slug} exists but was not created by load:seed; refusing to touch it.");
        }

        [$count, $store] = $this->context->run($store->tenant_id, fn () => [
            StorefrontRevalidation::muted(fn () => $this->fill($store, $user, $i, $productCount)), $store->refresh(),
        ]);

        return ['store' => $store, 'created' => $created, 'products' => $count];
    }

    private function fill(Store $store, User $user, int $i, int $productCount): int
    {
        // Growth: no monthly order cap for repeated runs (ops comp change, audited as system).
        $sub = Subscription::query()->with('plan')->whereIn('status', Subscription::CURRENT_STATUSES)->first();
        if ($sub !== null && ($sub->plan->code !== Plan::GROWTH || $sub->status !== Subscription::ACTIVE || $sub->current_period_end?->lt(now()->addDays(60)))) {
            $this->planChange->handle((string) $store->tenant_id, Plan::GROWTH, 'year', OpsActor::system('load-test seed (PHASE-9C §5.1)'));
        }

        StoreSetting::query()->where('store_id', $store->id)->update(['contact_phone' => '+88017000000'.self::number($i),
            'contact_email' => self::slug($i).'@load.storeplix.test', 'cod_enabled' => true]);
        $this->shipping->provisionDefaults($store);

        $categoryIds = [];
        foreach (self::CATEGORIES as $slug => $name) {
            $categoryIds[] = Category::query()->where('store_id', $store->id)->where('slug', $slug)->value('id')
                ?? $this->categories->create($store, ['name' => $name, 'slug' => $slug], $user)->id;
        }

        $stock = (int) config('loadtest.stock_per_variant', 100000);
        for ($n = 1; $n <= $productCount; $n++) {
            $slug = 'load-product-'.str_pad((string) $n, 3, '0', STR_PAD_LEFT);
            if (Product::query()->where('store_id', $store->id)->where('slug', $slug)->exists()) {
                continue;
            }
            $input = [
                'name' => 'Load Product '.str_pad((string) $n, 3, '0', STR_PAD_LEFT), 'slug' => $slug, 'status' => 'active',
                'category_ids' => [$categoryIds[$n % 2]],
                'variants' => [['sku' => 'LD'.self::number($i).'-'.$n, 'price_amount' => (500 + ($n % 20) * 100) * 100,
                    'cost_amount' => 30000, 'initial_on_hand' => $stock]],
                'tags' => ['load-test'],
            ];
            $this->products->create($store, ProductPayloadValidator::normalise($store, null, $input, true), $user, ['audit' => false]);
        }

        // Re-seed: top stock back up where a previous run sold more than half of it.
        $low = Inventory::query()->where('store_id', $store->id)->where('on_hand', '<', intdiv($stock, 2))->pluck('variant_id')->unique()->values();
        if ($low->isNotEmpty()) {
            $this->inventory->adjust((string) $store->id, 'correction', 'load-test re-seed',
                $low->map(fn ($id) => ['variant_id' => (string) $id, 'mode' => 'set', 'quantity' => $stock])->all(), (string) $user->id);
        }

        // Synthetic checkouts need neither an OTP nor an advance payment; the guard itself stays on.
        $this->guard->update((string) $store->id, ['otp_enabled' => false, 'advance_enabled' => false], $user);

        $this->launch->publish($store->refresh()); // draft → active (published_at), no-op when already live
        $local = StoreDomain::query()->where('store_id', $store->id)->where('hostname', self::host($i))->first();
        if ($local !== null && ! $local->is_primary) {
            $this->domains->makePrimary($store, $local, $user); // the storefront never redirects load-NN.localhost
        }

        return Product::query()->where('store_id', $store->id)->where('slug', 'like', 'load-product-%')->count();
    }

    /** @return list<object{id: string, name: string}> this seeder's tenants (marker checked) */
    public static function ownTenants(): array
    {
        // cross-tenant: load clean (platform table, names checked against the HMAC marker)
        $rows = PlatformDb::connection()->table('tenants')->where('name', 'like', 'Load test % [sp-load:%]')->get(['id', 'name']);

        return array_values(array_filter($rows->all(), fn (object $t) => self::ownsTenant($t)));
    }
}
