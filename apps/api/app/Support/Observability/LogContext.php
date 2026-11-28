<?php

declare(strict_types=1);

namespace App\Support\Observability;

use Illuminate\Support\Facades\Context;
use Throwable;

/**
 * PHASE-9A P9A-3 / P9A-5: the fields every log line may carry, kept in Laravel `Context` (follows queued jobs). Ids
 * only — never names, emails, phones or tokens. Tenant / store come from the TenantContext hooks, the user from the
 * auth event, job fields from the queue listeners; everything is cleared at the end of a request and after each job.
 */
final class LogContext
{
    public const FIELDS = [
        'request_id', 'tenant_id', 'store_id', 'user_id', 'platform_user_id', 'route',
        'job', 'job_id', 'queue', 'attempt',
    ];

    /** True between AssignRequestId and the end of the request: the tenant stays on the request's lines after the
     * tenant middleware clears its context (the access log is written at terminate). */
    private static bool $inRequest = false;

    public static function beginRequest(): void
    {
        self::$inRequest = true;
    }

    public static function tenant(?string $tenantId): void
    {
        if ($tenantId === null && self::$inRequest) {
            return;
        }
        self::put('tenant_id', $tenantId);
    }

    public static function store(?string $storeId): void
    {
        self::put('store_id', $storeId);
    }

    public static function user(string $userId, bool $platform): void
    {
        self::put($platform ? 'platform_user_id' : 'user_id', $userId);
        self::put($platform ? 'user_id' : 'platform_user_id', null);
    }

    /** @param array{job: string, job_id: string|null, queue: string|null, attempt: int} $fields */
    public static function job(array $fields): void
    {
        foreach ($fields as $key => $value) {
            self::put($key, $value);
        }
    }

    public static function clearJob(): void
    {
        foreach (['job', 'job_id', 'queue', 'attempt', 'tenant_id', 'store_id', 'user_id', 'platform_user_id'] as $key) {
            self::put($key, null);
        }
    }

    public static function flush(): void
    {
        self::$inRequest = false;
        try {
            Context::forget(self::FIELDS);
        } catch (Throwable) {
        }
    }

    private static function put(string $key, mixed $value): void
    {
        try {
            if ($value === null || $value === '') {
                Context::forget($key);
            } else {
                Context::add($key, $value);
            }
        } catch (Throwable) {
            // Context must never break a request or a job.
        }
    }
}
