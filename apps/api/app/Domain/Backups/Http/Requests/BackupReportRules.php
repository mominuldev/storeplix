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

    /**
     * RFC 3339 date-time (openapi `format: date-time`), years 1970–9999: anything else the lenient `date` rule takes
     * ("yesterday", year 0 or 10000+) would be a surprise or a Postgres error. Use with `date` (calendar check).
     */
    public const TIME = 'regex:/^(?:19[7-9]\d|[2-9]\d{3})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/Di';

    /** Single-line text without control characters (a NUL is a Postgres error). */
    public const LINE = 'not_regex:/[\x00-\x1F\x7F]/';

    /** A run or drill takes at most 7 days from `started_at` to `finished_at` (§4.1). */
    public const MAX_SPAN_SECONDS = 604800;

    /** Parses a date-time string as UTC; null when it is empty or invalid. */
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

    /** `started_at` ≤ `finished_at` ≤ `started_at` + 7 days (so `duration_seconds` always fits its int column). */
    public static function span(Validator $validator, mixed $startedAt, mixed $finishedAt): void
    {
        self::order($validator, 'started_at', $startedAt, $finishedAt, 'The start must not be after the finish.');
        $start = self::time($startedAt);
        $finish = self::time($finishedAt);
        if ($start !== null && $finish !== null && ! $validator->errors()->has('started_at')
            && $finish->gt($start->addSeconds(self::MAX_SPAN_SECONDS))) {
            $validator->errors()->add('started_at', 'The start must be at most 7 days before the finish.');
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
