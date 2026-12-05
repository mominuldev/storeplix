<?php

declare(strict_types=1);

/*
| PHASE-9D §2 (9d-A, ADR 0034): API security headers, HSTS, CSP report intake and the pentest readiness tools.
| The CSP modes are read by the storefront and nginx from the same env names; the API only reports them (P9D-4, Q451).
*/

$mode = static function (string $env, string $default): string {
    $value = strtolower(trim((string) env($env, $default)));

    return in_array($value, ['off', 'report-only', 'enforce'], true) ? $value : $default;
};

$rate = static function (mixed $value, float $default): float {
    return is_numeric($value) ? max(0.0, min(1.0, (float) $value)) : $default;
};

return [
    'csp' => [
        // P9D-4: off | report-only | enforce per surface (defaults: storefront report-only, SPAs enforce).
        'modes' => [
            'storefront' => $mode('CSP_MODE_STOREFRONT', 'report-only'),
            'merchant' => $mode('CSP_MODE_MERCHANT', 'enforce'),
            'admin' => $mode('CSP_MODE_ADMIN', 'enforce'),
        ],
        // P9D-5: share of storefront responses that carry report directives; the SPAs report on every response.
        'sample_rate' => [
            'storefront' => $rate(env('CSP_REPORT_SAMPLE_RATE', 0.1), 0.1),
            'merchant' => 1.0,
            'admin' => 1.0,
        ],
        // §2.5 intake limits (CSP_LIMITS in packages/types).
        'body_max_bytes' => 16384,
        'reports_per_body' => 20,
        'fields_per_hour' => 1000,
        'counter_ttl_seconds' => 172800,
        'retention_days' => 30,
        'per_ip_per_minute' => (int) env('CSP_REPORTS_PER_IP_PER_MINUTE', 60),
        'global_per_minute' => (int) env('CSP_REPORTS_GLOBAL_PER_MINUTE', 3000),
    ],

    'hsts' => [
        // P9D-7: only in production / staging over HTTPS; never on *.localhost.
        'enabled' => (bool) env('HSTS_ENABLED', false),
        'platform' => 'max-age=31536000; includeSubDomains',
        'custom_domain' => 'max-age=7776000',
    ],

    'dependency_audit' => [
        // PHASE-9D §3 / P9D-24 (S406): pulled from the scheduled GitHub workflow artifact; empty token or repository = no pull.
        'token' => (string) env('GITHUB_AUDIT_TOKEN', ''),
        'repository' => (string) env('GITHUB_AUDIT_REPOSITORY', ''),
        'api_base' => 'https://api.github.com', // fixed host, never from input
        'workflow' => 'security-scheduled.yml',
        'branch' => 'main',
        'artifact' => 'dependency-audit',
        'file' => 'dependency-audit.json',
        // The artifact zip is served by a redirect; only these hosts (exact or `*.` suffix) are followed, without the token.
        'redirect_hosts' => ['*.actions.githubusercontent.com', '*.blob.core.windows.net'],
        'max_bytes' => 5242880,
        'stale_hours' => 36,
        'timeout_seconds' => 20,
    ],

    'pentest' => [
        // PHASE-9D §6 (P9D-11, S398): pentest:seed / pentest:clean, refused in production whatever the flag.
        'enabled' => (bool) env('PENTEST_TOOLS_ENABLED', false),
        'credentials_dir' => 'pentest',
    ],
];
