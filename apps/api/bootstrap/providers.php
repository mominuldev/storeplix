<?php

use App\Domain\Admin\AdminServiceProvider;
use App\Domain\Billing\BillingServiceProvider;
use App\Domain\Catalog\CatalogServiceProvider;
use App\Domain\Couriers\CouriersServiceProvider;
use App\Domain\Developer\Webhooks\WebhooksServiceProvider;
use App\Domain\Documents\DocumentsServiceProvider;
use App\Domain\Domains\DomainsServiceProvider;
use App\Domain\LoadTest\LoadTestServiceProvider;
use App\Domain\Marketing\MarketingServiceProvider;
use App\Domain\Orders\CommerceServiceProvider;
use App\Domain\Payments\GatewaysServiceProvider;
use App\Domain\Security\SecurityServiceProvider;
use App\Domain\Sms\SmsServiceProvider;
use App\Domain\Stores\StoresServiceProvider;
use App\Domain\Tenancy\TenancyServiceProvider;
use App\Providers\AppServiceProvider;

return [
    AppServiceProvider::class,
    TenancyServiceProvider::class,
    StoresServiceProvider::class,
    BillingServiceProvider::class,
    CatalogServiceProvider::class,
    CommerceServiceProvider::class,
    SmsServiceProvider::class,
    DocumentsServiceProvider::class,
    GatewaysServiceProvider::class,
    CouriersServiceProvider::class,
    DomainsServiceProvider::class,
    AdminServiceProvider::class,
    WebhooksServiceProvider::class,
    MarketingServiceProvider::class,
    LoadTestServiceProvider::class,
    SecurityServiceProvider::class,
];
