<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

/**
 * PHASE-9D §2.5: the blocked resource of a report reduced to a keyword (`inline`, `eval`, `wasm-eval`, `data`, `blob`,
 * `self`, `extension`, `trusted-types-sink`) or an origin `scheme://host[:port]` (http/https/ws/wss, lowercase, valid
 * hostname ≤ 253 chars, default ports dropped). Path, query, user info and fragment never survive. A blocked origin
 * equal to the document's own origin becomes `self` (the shop's host is never stored). Anything else is `other`.
 */
final class CspBlocked
{
    private const KEYWORDS = ['inline', 'eval', 'wasm-eval', 'data', 'blob', 'self', 'trusted-types-sink'];

    private const SCHEMES = ['http' => 80, 'https' => 443, 'ws' => 80, 'wss' => 443];

    public static function normalise(?string $blocked, ?string $documentUrl = null): string
    {
        $value = strtolower(trim((string) $blocked));
        if ($value === '' || strlen($value) > 4096) {
            return 'other';
        }
        if (in_array($value, self::KEYWORDS, true)) {
            return $value;
        }
        $scheme = self::scheme($value);
        if ($scheme === null) {
            return 'other';
        }
        if (in_array($scheme, CspCatalog::EXTENSION_SCHEMES, true)) {
            return 'extension';
        }
        if ($scheme === 'data' || $scheme === 'blob') {
            return $scheme;
        }
        $origin = self::origin($value);
        if ($origin === null) {
            return 'other';
        }
        $document = $documentUrl !== null ? self::origin(strtolower(trim($documentUrl))) : null;

        return $document !== null && $document === $origin ? 'self' : $origin;
    }

    /** `scheme://host[:port]` of an http(s)/ws(s) URL, or null. */
    public static function origin(string $url): ?string
    {
        $scheme = self::scheme($url);
        if ($scheme === null || ! array_key_exists($scheme, self::SCHEMES) || ! str_starts_with(substr($url, strlen($scheme)), '://')) {
            return null;
        }
        $parts = parse_url($url);
        if ($parts === false || ! isset($parts['host'])) {
            return null;
        }
        $host = self::host((string) $parts['host']);
        if ($host === null) {
            return null;
        }
        $port = isset($parts['port']) ? (int) $parts['port'] : null;
        if ($port !== null && ($port < 1 || $port > 65535)) {
            return null;
        }
        $origin = $scheme.'://'.$host.($port !== null && $port !== self::SCHEMES[$scheme] ? ':'.$port : '');

        return strlen($origin) <= CspCatalog::BLOCKED_MAX ? $origin : null;
    }

    /** True when $origin's host is the platform domain or one of its subdomains. */
    public static function isPlatformOrigin(string $origin): bool
    {
        $platform = strtolower(trim((string) config('storeplix.platform_domain')));
        $host = parse_url($origin, PHP_URL_HOST);
        if ($platform === '' || ! is_string($host)) {
            return false;
        }

        return $host === $platform || str_ends_with($host, '.'.$platform);
    }

    private static function scheme(string $value): ?string
    {
        return preg_match('/^([a-z][a-z0-9+.-]{0,31}):/', $value, $m) === 1 ? $m[1] : null;
    }

    private static function host(string $host): ?string
    {
        $host = strtolower($host);
        if (str_starts_with($host, '[') && str_ends_with($host, ']')) {
            return filter_var(substr($host, 1, -1), FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false ? $host : null;
        }
        if (filter_var($host, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) {
            return $host;
        }
        if (strlen($host) > 253 || preg_match('/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/', $host) !== 1) {
            return null;
        }

        return $host;
    }
}
