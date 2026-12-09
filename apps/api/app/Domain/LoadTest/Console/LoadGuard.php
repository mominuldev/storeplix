<?php

declare(strict_types=1);

namespace App\Domain\LoadTest\Console;

use App\Domain\Tenancy\Support\PlatformDb;
use Throwable;

/**
 * PHASE-9C §5.1 (S386): the load tools refuse production whatever flags are passed, need LOAD_TOOLS_ENABLED=true, and
 * refuse unless every outbound channel a checkout can reach is fake or log-only (no real SMS, e-mail, courier or
 * payment call).
 */
final class LoadGuard
{
    /** @return string|null why the load tools are refused (null = allowed) */
    public static function refusal(): ?string
    {
        if (app()->environment('production') || config('app.env') === 'production') {
            return 'Refusing: the load tools never run in production.';
        }
        if (! (bool) config('loadtest.enabled')) {
            return 'Refusing: set LOAD_TOOLS_ENABLED=true (load-test environments only).';
        }
        if (! in_array((string) config('sms.driver'), ['fake', 'log'], true)) {
            return 'Refusing: SMS_DRIVER must be fake or log.';
        }
        if (! (bool) config('sms.providers_http_fake') && self::liveSmsProviders()) {
            return 'Refusing: an SMS provider is configured; set SMS_PROVIDERS_HTTP_FAKE=true.';
        }
        if (! in_array((string) config('mail.default'), ['log', 'array'], true)) {
            return 'Refusing: MAIL_MAILER must be log or array.';
        }
        if (! (bool) config('couriers.fake')) {
            return 'Refusing: COURIERS_FAKE must be true.';
        }
        if (! (bool) config('payments.fake')) {
            return 'Refusing: PAYMENTS_FAKE must be true.';
        }

        return null;
    }

    private static function liveSmsProviders(): bool
    {
        try {
            // cross-tenant: platform SMS providers (configuration, no tenant data)
            return PlatformDb::connection()->table('sms_providers')->where('role', '!=', 'draft')->exists();
        } catch (Throwable) {
            return true; // cannot tell: refuse
        }
    }
}
