<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Domain\Couriers\Models\CourierAccount;
use App\Domain\Integrations\IntegrationProvider;
use App\Domain\Integrations\Models\StoreIntegration;
use App\Domain\Payments\Models\PaymentGatewayAccount;
use App\Domain\Stores\Models\StoreDomain;
use App\Domain\Tenancy\Support\PlatformCache;
use Illuminate\Support\Facades\Cache;
use Throwable;

/**
 * PHASE-9A P9A-29 (Q385) / S358: platform-wide count of shops (tenants) with a connected account per provider — a
 * size-of-blast-radius hint, counts only, never a list. One query per provider on the platform connection, cached
 * 5 minutes under a platform key. SMS and email: null (every shop uses them).
 */
final class MerchantsConnected
{
    /** @return array<string, int|null> provider → count */
    public function counts(): array
    {
        try {
            return Cache::remember(PlatformCache::key('observability:merchants-connected'), 300, fn () => $this->compute());
        } catch (Throwable) {
            return [];
        }
    }

    /** @return array<string, int|null> */
    private function compute(): array
    {
        $out = ['sms' => null, 'email' => null];
        // cross-tenant: provider health card count (counts only, platform connection)
        foreach (['steadfast', 'pathao', 'redx'] as $p) {
            $out[$p] = (int) CourierAccount::withoutTenancy()->where('provider', $p)->where('status', CourierAccount::CONNECTED)->distinct()->count('tenant_id');
        }
        // cross-tenant: provider health card count
        foreach (['bkash', 'sslcommerz', 'nagad'] as $p) {
            $out[$p] = (int) PaymentGatewayAccount::withoutTenancy()->where('provider', $p)->where('status', PaymentGatewayAccount::CONNECTED)->distinct()->count('tenant_id');
        }
        // cross-tenant: provider health card count
        $integrations = fn (array $providers) => (int) StoreIntegration::withoutTenancy()->whereIn('provider', $providers)
            ->whereIn('status', StoreIntegration::ACTIVE)->distinct()->count('tenant_id');
        $out['meta'] = $integrations([IntegrationProvider::META_PIXEL, IntegrationProvider::META_CATALOG]);
        $out['google_merchant'] = $integrations([IntegrationProvider::GOOGLE_MERCHANT]);
        $out['anthropic'] = $integrations([IntegrationProvider::AI_WRITER]);
        // cross-tenant: provider health card count
        $out['cloudflare'] = (int) StoreDomain::withoutTenancy()->where('type', StoreDomain::TYPE_CUSTOM)
            ->where('status', StoreDomain::STATUS_ACTIVE)->distinct()->count('tenant_id');

        return $out;
    }
}
