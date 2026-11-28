<?php

declare(strict_types=1);

namespace App\Support\Observability;

use Throwable;

/**
 * PHASE-9A P9A-8 / S350: the PHP twin of `redactForTelemetry` (@storeplix/types). Used by the Monolog processor and
 * formatter, the Sentry `before_send` hook and exception context. Secret keys (and the `_token` / `_secret` /
 * `_password` / `_private_key` / `_api_key` suffixes) → `[redacted]`; phone keys digit-masked; inside every string:
 * Bearer/Basic credentials, Sanctum tokens, `sp_live_`/`sp_test_` keys, JWTs, secret query parameters, Luhn-valid card
 * numbers → `[redacted]`, and Bangladeshi mobiles masked (`01712345678` → `017******78`).
 */
final class Redactor
{
    public const REDACTED = '[redacted]';

    public const KEYS = [
        'password', 'password_confirmation', 'current_password', 'new_password', 'token', 'access_token', 'refresh_token',
        'id_token', 'api_key', 'api_secret', 'secret', 'client_secret', 'app_key', 'app_secret', 'authorization', 'cookie',
        'set_cookie', 'x_storefront_key', 'x_xsrf_token', 'x_csrf_token', 'credentials', 'private_key',
        'merchant_private_key', 'store_password', 'signature', 'otp', 'otp_code', 'verification_code', 'totp', 'totp_code',
        'recovery_code', 'code_verifier', 'pin', 'wallet_pin', 'card_number', 'pan', 'cvv', 'cvc', 'dsn', 'metrics_token',
    ];

    public const SUFFIXES = ['_token', '_secret', '_password', '_private_key', '_api_key'];

    public const PHONE_KEYS = ['phone', 'mobile', 'msisdn', 'phone_number', 'customer_phone', 'recipient_phone'];

    private const MAX_DEPTH = 8;

    public static function normalizeKey(string|int $key): string
    {
        return str_replace('-', '_', strtolower((string) $key));
    }

    public static function isRedactedKey(string|int $key): bool
    {
        $k = self::normalizeKey($key);
        if (in_array($k, self::KEYS, true)) {
            return true;
        }
        foreach (self::SUFFIXES as $suffix) {
            if (str_ends_with($k, $suffix)) {
                return true;
            }
        }

        return false;
    }

    public static function isPhoneKey(string|int $key): bool
    {
        return in_array(self::normalizeKey($key), self::PHONE_KEYS, true);
    }

    private static function maskDigits(string $run): string
    {
        $len = strlen($run);

        return $len < 7 ? $run : substr($run, 0, 3).str_repeat('*', $len - 5).substr($run, -2);
    }

    /** BD mobiles anywhere in a string: `01712345678` → `017******78`, `+8801712345678` → `+88017******78`. */
    public static function maskPhones(string $text): string
    {
        return (string) preg_replace_callback('/(?<!\d)(\+?88)?(01[3-9]\d{8})(?!\d)/',
            fn (array $m) => ($m[1] ?? '').self::maskDigits($m[2]), $text);
    }

    private static function luhn(string $digits): bool
    {
        $sum = 0;
        $len = strlen($digits);
        for ($i = 0; $i < $len; $i++) {
            $d = (int) $digits[$len - 1 - $i];
            if ($i % 2 === 1) {
                $d *= 2;
                if ($d > 9) {
                    $d -= 9;
                }
            }
            $sum += $d;
        }

        return $sum % 10 === 0;
    }

    public static function redactText(string $text): string
    {
        $r = self::REDACTED;
        $text = (string) preg_replace('/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/i', '$1 '.$r, $text);
        $text = (string) preg_replace('/\b\d+\|[A-Za-z0-9]{40,}\b/', $r, $text);
        $text = (string) preg_replace('/\bsp_(live|test)_[A-Za-z0-9]{16,}\b/', $r, $text);
        $text = (string) preg_replace('/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/', $r, $text);
        $text = (string) preg_replace('/([?&](?:token|access_token|key|signature|code|otp|password|secret)=)[^&#\s"\']+/i', '${1}'.$r, $text);
        $text = (string) preg_replace_callback('/(?<!\d)[2-6](?:[ -]?\d){12,18}(?!\d)/',
            fn (array $m) => self::luhn((string) preg_replace('/[ -]/', '', $m[0])) ? $r : $m[0], $text);

        return self::maskPhones($text);
    }

    /**
     * Deep copy with secrets removed. Objects: Throwable → class + redacted message (kept as-is with $keepThrowables, for
     * the log formatter, which normalises and redacts them with their trace); others → their class name.
     */
    public static function redact(mixed $value, int $depth = 0, bool $keepThrowables = false): mixed
    {
        if ($depth > self::MAX_DEPTH) {
            return '[truncated]';
        }
        if (is_string($value)) {
            return self::redactText($value);
        }
        if ($value instanceof Throwable) {
            if ($keepThrowables) {
                return $value;
            }

            return ['class' => $value::class, 'message' => self::redactText($value->getMessage())];
        }
        if ($value instanceof \JsonSerializable && ! $value instanceof \UnitEnum) {
            $value = $value->jsonSerialize();
        }
        if ($value instanceof \UnitEnum) {
            return $value instanceof \BackedEnum ? $value->value : $value->name;
        }
        if (is_object($value)) {
            return method_exists($value, '__toString') ? self::redactText((string) $value) : '['.$value::class.']';
        }
        if (! is_array($value)) {
            return $value;
        }
        $out = [];
        foreach ($value as $k => $v) {
            if (is_string($k) && self::isRedactedKey($k)) {
                $out[$k] = self::REDACTED;
            } elseif (is_string($k) && self::isPhoneKey($k) && (is_string($v) || is_int($v))) {
                $out[$k] = (string) preg_replace_callback('/\d{7,}/', fn (array $m) => self::maskDigits($m[0]), (string) $v);
            } else {
                $out[$k] = self::redact($v, $depth + 1, $keepThrowables);
            }
        }

        return $out;
    }
}
