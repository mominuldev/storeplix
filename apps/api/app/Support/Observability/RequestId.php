<?php

declare(strict_types=1);

namespace App\Support\Observability;

use Illuminate\Support\Facades\Context;
use Illuminate\Support\Str;

/**
 * PHASE-9A P9A-4 / S351: one id per request. An inbound `X-Request-Id` is kept only when it matches
 * `^[A-Za-z0-9._-]{8,64}$` (no newlines, quotes or long values reach a log line); anything else is replaced by a new
 * ULID. The id lives in Laravel `Context` (so it follows queued jobs) and is never used as a cache or database key.
 */
final class RequestId
{
    public const HEADER = 'X-Request-Id';

    public const CONTEXT_KEY = 'request_id';

    public const PATTERN = '/^[A-Za-z0-9._-]{8,64}$/';

    public static function accept(mixed $inbound): string
    {
        return is_string($inbound) && preg_match(self::PATTERN, $inbound) === 1 ? $inbound : (string) Str::ulid();
    }

    public static function current(): ?string
    {
        $id = Context::get(self::CONTEXT_KEY);

        return is_string($id) && $id !== '' ? $id : null;
    }
}
