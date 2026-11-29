<?php

declare(strict_types=1);

namespace App\Domain\Backups\Http\Requests;

use Carbon\CarbonImmutable;
use Illuminate\Validation\Validator;
use Throwable;

/** PHASE-9B §4.1 shared rules for the three machine reports (openapi 1.29.0 *ReportInput schemas). */
final class BackupReportRules
{
    public const RUN_ID = 'regex:/^[A-Za-z0-9._:-]{8,80}$/';

    public const REPORTER = 'regex:/^[A-Za-z0-9._-]+$/';

    public const WAL_SEGMENT = 'regex:/^[0-9A-F]{24}$/';

    /** Accepts an ISO-8601 date-time string; parsed as UTC. */
    public static function time(mixed $value): ?CarbonImmutable
    {
        if (! is_string($value) || $value === '') {
            return null;
        }
        try {
            return CarbonImmutable::parse($value)->utc();
        } catch (Throwable) {
            return null;
        }
    }

    /** `field` ≤ now + 5 min and ≥ now − 30 days (§4.1). */
    public static function recent(Validator $validator, string $field, mixed $value): void
    {
        $t = self::time($value);
        if ($t === null || $validator->errors()->has($field)) {
            return;
        }
        $now = CarbonImmutable::now();
        if ($t->gt($now->addMinutes(5))) {
            $validator->errors()->add($field, 'This time is in the future.');
        } elseif ($t->lt($now->subDays((int) 30))) {
            $validator->errors()->add($field, 'This time is older than 30 days.');
        }
    }

    /** `before` ≤ `after` (both valid). */
    public static function order(Validator $validator, string $field, mixed $before, mixed $after, string $message): void
    {
        $a = self::time($before);
        $b = self::time($after);
        if ($a !== null && $b !== null && $a->gt($b) && ! $validator->errors()->has($field)) {
            $validator->errors()->add($field, $message);
        }
    }
}
