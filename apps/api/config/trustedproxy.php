<?php

declare(strict_types=1);

/*
| PHASE-9D P9D-10 (Q428, S397): proxies whose X-Forwarded-* headers are trusted, read by the framework's TrustProxies
| middleware from config at request time — so `php artisan optimize` (cached config, where env() returns null) keeps the
| real client IP for per-IP limits. TRUSTED_PROXIES: comma-separated IPs/CIDRs, or `*` (any caller). Empty = none.
*/

$raw = trim((string) env('TRUSTED_PROXIES', ''));
$list = array_values(array_filter(array_map('trim', explode(',', $raw)), static fn (string $v): bool => $v !== ''));

return [
    'proxies' => match (true) {
        $list === [] => null,
        $list === ['*'], $list === ['**'] => '*',
        default => $list,
    },
];
