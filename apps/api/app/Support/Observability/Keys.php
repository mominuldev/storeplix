<?php

declare(strict_types=1);

namespace App\Support\Observability;

use Carbon\CarbonInterface;

/**
 * PHASE-9A §4.3 / §5.1: every observability key. Built only from fixed sets (metric family, component, provider,
 * queue, rule) and the UTC minute — never a tenant, store, user, host, IP or request id (P9A-12, S351, S357).
 */
final class Keys
{
    public const CURRENT = 'obs:current';

    public const CHECKED_AT = 'obs:checked_at';

    public const QUEUES = 'obs:queues';

    public const HEARTBEAT = 'obs:heartbeat';

    public const ALERTS = 'obs:alerts';

    public const EVALUATOR_LAST_RUN = 'obs:evaluator:last_run';

    public const PROBE_FAILURES = 'obs:probe_failures';

    public static function metric(string $family): string
    {
        return 'obs:m:'.$family;
    }

    public static function minute(CarbonInterface $at): string
    {
        return $at->copy()->utc()->format('YmdHi');
    }

    public static function httpWindow(CarbonInterface|string $minute): string
    {
        return 'obs:http:'.(is_string($minute) ? $minute : self::minute($minute));
    }

    public static function providerWindow(string $provider, CarbonInterface|string $minute): string
    {
        return 'obs:prov:'.$provider.':'.(is_string($minute) ? $minute : self::minute($minute));
    }

    /** One hash per minute: component → JSON state (status, reason, metrics); TTL 2 h. */
    public static function minuteStates(CarbonInterface|string $minute): string
    {
        return 'obs:minute:'.(is_string($minute) ? $minute : self::minute($minute));
    }
}
