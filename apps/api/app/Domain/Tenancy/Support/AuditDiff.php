<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Support;

use App\Support\Observability\Redactor;

/**
 * PHASE-9D §4.6 (P9D-21, S403): opt-in before/after diffs for `meta.diff`.
 *
 * Only fields allowlisted for the subject type in config('audit.diff.subjects') are kept: `fields` with their values
 * (scalars; strings ≤ max_string chars, longer strings are cut), `secret` as `{redacted: true}` (changed, no values).
 * Unchanged fields and every other field are omitted; a field whose name looks secret or like a phone (9a Redactor key
 * rules) is never recorded with values. Every recorded string value then passes the 9a Redactor text rules (BD phones,
 * key-like strings, cards) and e-mail masking: an audit row is append-only forever, so no secret, token, phone or
 * e-mail address may reach it.
 */
final class AuditDiff
{
    /**
     * @param  array<string, mixed>  $before  flat field => value (nested arrays are flattened with dots)
     * @param  array<string, mixed>  $after
     * @return array<string, array{before: mixed, after: mixed}|array{redacted: true}>
     */
    public static function between(array $before, array $after, string $subjectType): array
    {
        $rules = (array) config("audit.diff.subjects.{$subjectType}", []);
        $fields = array_values((array) ($rules['fields'] ?? []));
        $secret = array_values((array) ($rules['secret'] ?? []));
        $before = self::flatten($before, '', $secret);
        $after = self::flatten($after, '', $secret);
        $out = [];
        foreach (array_unique([...array_keys($before), ...array_keys($after)]) as $field) {
            $field = (string) $field;
            $b = $before[$field] ?? null;
            $a = $after[$field] ?? null;
            if ($b === $a) {
                continue;
            }
            if (self::matches($field, $secret) || Redactor::isRedactedKey(self::leaf($field)) || Redactor::isPhoneKey(self::leaf($field))) {
                if (self::matches($field, $secret) || self::matches($field, $fields)) {
                    $out[$field] = ['redacted' => true];
                }

                continue;
            }
            if (! self::matches($field, $fields)) {
                continue;
            }
            $out[$field] = ['before' => self::clean(self::scalar($b)), 'after' => self::clean(self::scalar($a))];
        }
        ksort($out);

        return $out;
    }

    /** Meta with `diff` added only when something allowlisted changed. @param array<string, mixed> $meta @return array<string, mixed> */
    public static function attach(array $meta, array $before, array $after, string $subjectType): array
    {
        $diff = self::between($before, $after, $subjectType);

        return $diff === [] ? $meta : $meta + ['diff' => $diff];
    }

    /** Masks e-mail addresses anywhere in a string (`a.b@shop.com` → `[email]`). */
    public static function maskEmails(string $text): string
    {
        return (string) preg_replace('/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/', '[email]', $text);
    }

    /** Values only (the field names are allowlisted): 9a Redactor text rules (tokens, keys, cards, BD phones) + e-mails. */
    private static function clean(string|int|float|bool|null $value): string|int|float|bool|null
    {
        return is_string($value) ? self::maskEmails(Redactor::redactText($value)) : $value;
    }

    private static function scalar(mixed $value): string|int|float|bool|null
    {
        if ($value === null || is_bool($value) || is_int($value) || is_float($value)) {
            return $value;
        }
        if ($value instanceof \BackedEnum) {
            $value = $value->value;
        } elseif ($value instanceof \DateTimeInterface) {
            $value = $value->format(DATE_ATOM);
        }
        if (is_scalar($value) || $value instanceof \Stringable) {
            return mb_substr((string) $value, 0, max(1, (int) config('audit.diff.max_string', 200)));
        }

        return null;
    }

    /** @param list<string> $patterns */
    private static function matches(string $field, array $patterns): bool
    {
        foreach ($patterns as $p) {
            $p = (string) $p;
            if ($p === $field || (str_ends_with($p, '.*') && str_starts_with($field, substr($p, 0, -1)))) {
                return true;
            }
        }

        return false;
    }

    private static function leaf(string $field): string
    {
        $pos = strrpos($field, '.');

        return $pos === false ? $field : substr($field, $pos + 1);
    }

    /**
     * A secret field listed by exact name stays one field even when its value is an array (compared by fingerprint, never
     * recorded), so `credentials: {…}` is reported as `credentials` changed instead of vanishing as unlisted sub-keys.
     *
     * @param  array<string, mixed>  $values
     * @param  list<string>  $secret
     * @return array<string, mixed>
     */
    private static function flatten(array $values, string $prefix = '', array $secret = []): array
    {
        $out = [];
        foreach ($values as $k => $v) {
            $key = $prefix.$k;
            if (is_array($v) && in_array($key, $secret, true)) {
                $out[$key] = hash('sha256', serialize($v));
            } elseif (is_array($v) && $v !== [] && ! array_is_list($v)) {
                $out += self::flatten($v, $key.'.', $secret);
            } elseif (is_array($v)) {
                $out[$key] = $v === [] ? null : implode(',', array_map(fn ($x) => is_scalar($x) ? (string) $x : '', $v));
            } else {
                $out[$key] = $v;
            }
        }

        return $out;
    }
}
