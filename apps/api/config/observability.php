<?php

declare(strict_types=1);

/*
 * PHASE-9A-CONTRACT (ADR 0031): logs, metrics, health, alert rules and incidents. Every threshold the in-app evaluator
 * and the cards use lives here; infrastructure/observability/prometheus/rules/storeplix.rules.yml mirrors the alert
 * defaults (ObservabilityRulesParityTest).
 */

$list = static fn (string $value): array => array_values(array_filter(array_map('trim', explode(',', $value))));
$num = static fn (string $key, int|float $default): int|float => is_numeric(env($key)) ? 0 + env($key) : $default;

return [
    // Where counters, minute windows and the current health state live (P9A-11). `redis` (production: the
    // `observability` Redis connection, DB REDIS_OBSERVABILITY_DB) or `cache` (tests / local runs without Redis: the
    // cache store below, not shared across hosts).
    'store' => env('OBSERVABILITY_STORE', 'redis'),
    'cache_store' => env('OBSERVABILITY_CACHE_STORE'),
    'redis_connection' => 'observability',

    // P9A-4: inbound X-Request-Id kept only when it matches (REQUEST_ID_PATTERN in @storeplix/types).
    'request_id_pattern' => '/^[A-Za-z0-9._-]{8,64}$/',

    'node_id' => env('OBSERVABILITY_NODE_ID') ?: null,

    // P9A-13: empty = /internal/metrics answers 404.
    'metrics_token' => (string) env('METRICS_TOKEN', ''),
    'release' => (string) env('APP_RELEASE', 'dev'),

    // P9A-14 retention.
    'window_ttl_seconds' => 7200,
    'samples_days' => 30,
    'probes_days' => 7,

    // P9A-21: the latest health:check older than this → stale, overall unknown.
    'stale_after_seconds' => 180,

    // §4.2 readiness.
    'readiness' => [
        'check_timeout_seconds' => 2,
        'storage_cache_seconds' => 30,
        'gotenberg_cache_seconds' => 30,
    ],

    // §5.1 internal probe URLs (env only, never input; plain HTTP client, 3 s, no redirects — S359).
    'probes' => [
        'timeout_seconds' => 3,
        'api_ready_url' => env('OBSERVABILITY_API_READY_URL', 'http://nginx:8000/api/v1/health/ready'),
        'storefront_url' => env('OBSERVABILITY_STOREFRONT_HEALTH_URL', 'http://storefront:3010/api/health'),
        'merchant_dashboard_url' => env('OBSERVABILITY_MERCHANT_DASHBOARD_URL', 'http://merchant-dashboard:5183/'),
        'prometheus_url' => env('OBSERVABILITY_PROMETHEUS_URL', ''),
        'db_cpu_query' => env('OBSERVABILITY_DB_CPU_QUERY') ?: '100 * (1 - avg(rate(node_cpu_seconds_total{job="node-db",mode="idle"}[10m])))',
    ],

    // §5.5 links (null hides the button).
    'links' => [
        'sentry_url' => env('OBSERVABILITY_SENTRY_URL') ?: null,
        'grafana_url' => env('OBSERVABILITY_GRAFANA_URL') ?: null,
    ],

    // P9A-31 (Q388): on-call recipients, else SUPPORT_TEAM_EMAIL, else none.
    'oncall_emails' => $list((string) env('OBSERVABILITY_ONCALL_EMAILS', '')),

    // P9A-18 provider status.
    'providers' => [
        'down_windows' => 3,
        'down_min_calls' => 3,
        'down_error_ratio' => 0.5,
        'down_lookback_minutes' => 15,
        'degraded_window_minutes' => 5,
        'degraded_min_calls' => 5,
        'degraded_error_ratio' => 0.10,
        'unknown_after_minutes' => 30,
        'slow_ms' => [
            'default' => 3000,
            'sms' => 5000,
            'email' => 5000,
            'anthropic' => 45000,
        ],
    ],

    // P9A-22 thresholds per internal component.
    'components' => [
        'api' => [
            'degraded_5xx_ratio' => 0.01, 'degraded_5xx_window_minutes' => 5, 'min_requests' => 100,
            'degraded_p95_ms' => 500, 'p95_window_minutes' => 10,
            'down_5xx_ratio' => 0.25, 'down_min_requests' => 20,
        ],
        'storefront' => ['degraded_ms' => 1500, 'down_failures' => 2],
        'merchant_dashboard' => ['degraded_ms' => 1500, 'down_failures' => 2],
        'scheduler' => ['degraded_seconds' => 90, 'down_seconds' => 180],
        'postgres' => ['degraded_ms' => 200, 'degraded_connections_ratio' => 0.80],
        'redis' => ['degraded_memory_ratio' => 0.85, 'degraded_ms' => 50],
        'gotenberg' => ['degraded_ms' => 2000],
        'object_storage' => ['degraded_ms' => 2000],
    ],

    // §5.2 card subtitles (fixed strings).
    'subtitles' => [
        'api' => 'Laravel · /api/v1',
        'storefront' => 'Next.js · shopper storefronts',
        'merchant_dashboard' => 'React · merchant app',
        'scheduler' => 'Laravel scheduler · cron',
        'postgres' => 'Primary database',
        'redis' => 'Cache, queues & sessions',
        'gotenberg' => 'PDF rendering',
        'object_storage' => 'S3-compatible media storage',
        'backups' => 'Base backups · WAL · PITR', // Phase 9b (P9B-10)
        'steadfast' => 'Steadfast courier API',
        'pathao' => 'Pathao courier API',
        'redx' => 'RedX courier API',
        'bkash' => 'bKash tokenized checkout',
        'sslcommerz' => 'SSLCommerz payment gateway',
        'nagad' => 'Nagad payment gateway',
        'sms' => 'Platform SMS providers',
        'email' => 'Transactional email (SMTP)',
        'meta' => 'Conversions API & catalog sync',
        'google_merchant' => 'Product feed sync',
        'cloudflare' => 'Custom domains & SSL',
        'anthropic' => 'AI product descriptions',
    ],

    // §5.4 queues (QUEUE_NAMES order) and their descriptions.
    'queues' => [
        'warn_seconds' => 180,
        'threshold_seconds' => 300,
        'names' => [
            'default' => 'General jobs',
            'media' => 'Image processing',
            'notifications' => 'Order emails & SMS',
            'sms' => 'Inbox SMS replies',
            'webhooks' => 'Incoming provider webhooks',
            'webhooks-out' => 'Merchant webhooks',
            'tracking' => 'Server-side tracking events',
            'documents' => 'Invoices & labels (PDF)',
            'bulk' => 'Imports, exports & bulk actions',
            'campaigns' => 'Marketing campaigns',
            'automations' => 'Automations',
            'domains' => 'Custom domain checks',
            'billing' => 'Platform billing',
            'feeds' => 'Product feed syncs',
            'ai' => 'AI generations',
        ],
        // `feeds` jobs run on their own Redis connection (8.9d).
        'connections' => ['feeds' => 'redis-feeds'],
    ],

    // §6.1 alert rules (thresholds mirrored by the Prometheus rule file).
    'alerts' => [
        'api_5xx_rate' => [
            'name' => 'API 5xx rate', 'severity' => 'sev1',
            'threshold' => (float) $num('OBSERVABILITY_ALERT_API_5XX_PERCENT', 1), // percent
            'window_minutes' => 5, 'min_requests' => 100,
            'condition' => '5xx > 1 % of requests over 5 min',
        ],
        'api_p95_latency' => [
            'name' => 'API p95 latency', 'severity' => 'sev3',
            'threshold' => (int) $num('OBSERVABILITY_ALERT_API_P95_MS', 500), // ms
            'window_minutes' => 10, 'min_requests' => 100,
            'condition' => 'p95 > 500 ms over 10 min',
        ],
        'queue_wait' => [
            'name' => 'Queue wait', 'severity' => 'sev2',
            'threshold' => (int) $num('OBSERVABILITY_ALERT_QUEUE_WAIT_SECONDS', 300), // seconds
            'condition' => 'Oldest job waiting > 5 min',
        ],
        'db_cpu' => [
            'name' => 'Database CPU', 'severity' => 'sev2',
            'threshold' => (float) $num('OBSERVABILITY_ALERT_DB_CPU_PERCENT', 80), // percent
            'window_minutes' => 10,
            'condition' => 'CPU > 80 % for 10 min',
        ],
        'redis_memory' => [
            'name' => 'Redis memory', 'severity' => 'sev2',
            'threshold' => (float) $num('OBSERVABILITY_ALERT_REDIS_MEMORY_PERCENT', 85), // percent
            'condition' => 'Memory > 85 %',
        ],
        'scheduler_heartbeat' => [
            'name' => 'Scheduler heartbeat', 'severity' => 'sev2',
            'threshold' => (int) $num('OBSERVABILITY_ALERT_SCHEDULER_SECONDS', 180), // seconds
            'condition' => 'No heartbeat for 3 min',
        ],
        'provider_down' => [
            'name' => 'Provider health', 'severity' => 'sev2',
            'condition' => 'Provider down (3 failed windows)',
        ],
        // Phase 9b (PHASE-9B §6.1, P9B-12), component `backups`; `no_data` while backups are not monitored / reported.
        'backup_stale' => [
            'name' => 'Base backup age', 'severity' => 'sev2',
            'threshold' => (int) $num('OBSERVABILITY_ALERT_BACKUP_MAX_AGE_HOURS', 26), // hours
            'condition' => 'No successful base backup for 26 h',
        ],
        'wal_archive_stale' => [
            'name' => 'WAL archiving', 'severity' => 'sev2',
            'threshold' => (int) $num('OBSERVABILITY_ALERT_WAL_MAX_LAG_MINUTES', 10), // minutes
            'condition' => 'WAL not archived for 10 min or archiving failing',
        ],
        'restore_drill_overdue' => [
            'name' => 'Restore drill', 'severity' => 'sev3',
            'threshold' => (int) $num('OBSERVABILITY_ALERT_DRILL_MAX_AGE_DAYS', 35), // days
            'condition' => 'No passed restore drill for 35 days',
        ],
        // Phase 9d-B (PHASE-9D P9D-23): tamper evidence is a sev1 (component postgres); stale sealing sev2 (scheduler).
        'audit_chain_broken' => [
            'name' => 'Audit chain', 'severity' => 'sev1',
            'condition' => 'Last finished audit chain verification failed',
        ],
        'audit_seal_stale' => [
            'name' => 'Audit sealing', 'severity' => 'sev2',
            'threshold' => (int) $num('OBSERVABILITY_ALERT_AUDIT_SEAL_STALE_SECONDS', 900), // seconds
            'condition' => 'Oldest unsealed audit row older than 15 min',
        ],
    ],

    // P9A-32: `health:fake --hold` flag file (refused in production by the boot check); null = storage/framework.
    'fake_hold_path' => null,
];
