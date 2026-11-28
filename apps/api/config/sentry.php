<?php

declare(strict_types=1);

use App\Support\Observability\SentryScrubber;

/*
 * PHASE-9A P9A-9 / §3.4 / S360: Sentry-compatible error reporting (sentry.io or GlitchTip, Q389). An empty
 * SENTRY_LARAVEL_DSN means the SDK is not initialised and nothing is ever sent. No default PII, user id only, no
 * tracing, no SQL breadcrumbs or bindings; every event passes SentryScrubber (the Redactor).
 */
return [
    'dsn' => env('SENTRY_LARAVEL_DSN') ?: null,
    'release' => env('APP_RELEASE', 'dev'),
    'environment' => env('SENTRY_ENVIRONMENT') ?: env('APP_ENV', 'production'),
    'sample_rate' => 1.0,
    'traces_sample_rate' => 0.0,
    'profiles_sample_rate' => null,
    'enable_logs' => false,
    'enable_metrics' => false,
    'send_default_pii' => false,
    'max_request_body_size' => 'never',
    // No source lines around stack frames (they could carry literals); file + line are enough with the release.
    'context_lines' => 0,
    'before_send' => [SentryScrubber::class, 'beforeSend'],
    'before_breadcrumb' => [SentryScrubber::class, 'beforeBreadcrumb'],
    'ignore_transactions' => ['/up'],
    'breadcrumbs' => [
        'logs' => true,
        'cache' => false,
        'livewire' => false,
        'sql_queries' => false,
        'sql_bindings' => false,
        'queue_info' => true,
        'command_info' => true,
        'http_client_requests' => true,
        'notifications' => false,
    ],
    'crons' => [
        'monitor_scheduled_tasks' => false,
        'exclude_scheduled_tasks' => [],
    ],
    'tracing' => [
        'queue_job_transactions' => false,
        'queue_jobs' => false,
        'sql_queries' => false,
        'sql_bindings' => false,
        'sql_origin' => false,
        'views' => false,
        'livewire' => false,
        'http_client_requests' => false,
        'cache' => false,
        'redis_commands' => false,
        'notifications' => false,
        'missing_routes' => false,
        'continue_after_response' => false,
        'default_integrations' => false,
    ],
];
