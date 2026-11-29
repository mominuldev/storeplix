<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

/**
 * PHASE-9A §5 catalogue (mirror of HEALTH_COMPONENTS / QUEUE_NAMES in @storeplix/types): 9 internal components and 12
 * providers in page order, and 15 queues. `gotenberg` is omitted unless the PDF driver is `gotenberg`; `backups`
 * (Phase 9b, P9B-10) unless BACKUPS_MONITORED is true.
 */
final class ComponentCatalog
{
    public const STATUSES = ['operational', 'degraded', 'down', 'unknown'];

    /** worst first; unknown never wins over a known state (P9A-21). */
    public const RANK = ['down' => 3, 'degraded' => 2, 'operational' => 1, 'unknown' => 0];

    public const GROUPS = [
        'platform' => 'Platform services',
        'couriers' => 'Couriers',
        'payments' => 'Payment gateways',
        'messaging' => 'Messaging, feeds & services',
    ];

    /** key => [group, kind, name] */
    public const COMPONENTS = [
        'api' => ['platform', 'internal', 'API'],
        'storefront' => ['platform', 'internal', 'Storefront'],
        'merchant_dashboard' => ['platform', 'internal', 'Merchant dashboard'],
        'scheduler' => ['platform', 'internal', 'Scheduler'],
        'postgres' => ['platform', 'internal', 'PostgreSQL'],
        'redis' => ['platform', 'internal', 'Redis'],
        'gotenberg' => ['platform', 'internal', 'Gotenberg'],
        'object_storage' => ['platform', 'internal', 'Object storage'],
        'backups' => ['platform', 'internal', 'Backups'],
        'steadfast' => ['couriers', 'provider', 'Steadfast'],
        'pathao' => ['couriers', 'provider', 'Pathao'],
        'redx' => ['couriers', 'provider', 'RedX'],
        'bkash' => ['payments', 'provider', 'bKash'],
        'sslcommerz' => ['payments', 'provider', 'SSLCommerz'],
        'nagad' => ['payments', 'provider', 'Nagad'],
        'sms' => ['messaging', 'provider', 'SMS gateway'],
        'email' => ['messaging', 'provider', 'Email'],
        'meta' => ['messaging', 'provider', 'Meta CAPI & catalog'],
        'google_merchant' => ['messaging', 'provider', 'Google Merchant feed'],
        'cloudflare' => ['messaging', 'provider', 'Cloudflare for SaaS'],
        'anthropic' => ['messaging', 'provider', 'Anthropic AI'],
    ];

    public const QUEUES = [
        'default', 'media', 'notifications', 'sms', 'webhooks', 'webhooks-out', 'tracking', 'documents', 'bulk', 'campaigns',
        'automations', 'domains', 'billing', 'feeds', 'ai',
    ];

    /** Card keys shown now (gotenberg only with the gotenberg PDF driver, backups only when monitored). @return list<string> */
    public static function components(): array
    {
        return array_values(array_filter(array_keys(self::COMPONENTS), fn (string $k) => match ($k) {
            'gotenberg' => self::gotenbergEnabled(),
            'backups' => self::backupsMonitored(),
            default => true,
        }));
    }

    /** @return list<string> */
    public static function internal(): array
    {
        return array_values(array_filter(self::components(), fn (string $k) => self::COMPONENTS[$k][1] === 'internal'));
    }

    /** @return list<string> */
    public static function providers(): array
    {
        return array_values(array_filter(array_keys(self::COMPONENTS), fn (string $k) => self::COMPONENTS[$k][1] === 'provider'));
    }

    /** @return list<string> `queue:{name}` */
    public static function queueComponents(): array
    {
        return array_map(fn (string $q) => 'queue:'.$q, self::QUEUES);
    }

    /** Everything an incident may name (MonitoredComponentKey): every component (gotenberg included) and every queue. @return list<string> */
    public static function monitoredKeys(): array
    {
        return [...array_keys(self::COMPONENTS), ...self::queueComponents()];
    }

    /** Shown components + queues (what health:check writes each minute). @return list<string> */
    public static function tracked(): array
    {
        return [...self::components(), ...self::queueComponents()];
    }

    public static function isProvider(string $key): bool
    {
        return (self::COMPONENTS[$key][1] ?? null) === 'provider';
    }

    public static function name(string $key): string
    {
        if (str_starts_with($key, 'queue:')) {
            return 'Queue · '.substr($key, 6);
        }

        return self::COMPONENTS[$key][2] ?? $key;
    }

    public static function group(string $key): string
    {
        return self::COMPONENTS[$key][0] ?? 'platform';
    }

    public static function kind(string $key): string
    {
        return str_starts_with($key, 'queue:') ? 'queue' : (self::COMPONENTS[$key][1] ?? 'internal');
    }

    public static function subtitle(string $key): string
    {
        return (string) config("observability.subtitles.{$key}", '');
    }

    public static function gotenbergEnabled(): bool
    {
        return config('documents.driver') === 'gotenberg';
    }

    /** PHASE-9B P9B-10: the `backups` card is shown only when BACKUPS_MONITORED is true. */
    public static function backupsMonitored(): bool
    {
        return (bool) config('backups.monitored', false);
    }

    /** Worst known status (down > degraded > operational); unknown only when nothing is known. @param iterable<string> $statuses */
    public static function worst(iterable $statuses): string
    {
        $worst = 'unknown';
        foreach ($statuses as $s) {
            if ((self::RANK[$s] ?? 0) > self::RANK[$worst]) {
                $worst = $s;
            }
        }

        return $worst;
    }
}
