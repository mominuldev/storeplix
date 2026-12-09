<?php

/*
| Postgres row-level security (PHASE-5B-CONTRACT §2.2, ADR 0012).
|
| TENANCY_RLS=true turns on GUC syncing (app.tenant_id / app.user_id follow the TenantContext and the signed-in
| user), the definer-function lookups for pre-tenant paths, and the withoutTenancy() reroute to the admin
| connection. It only has an effect when the default connection is Postgres: sqlite ignores it.
|
| With TENANCY_RLS=true the app must NOT connect as the schema owner or a superuser (boot check).
*/

return [

    'rls' => (bool) env('TENANCY_RLS', false),

    // Schema owner (migrations, seeders): `php artisan migrate --database=pgsql_owner`.
    'owner_connection' => 'pgsql_owner',

    // BYPASSRLS platform role: withoutTenancy(), console commands, scheduler, platform jobs, future /admin/*.
    'admin_connection' => 'pgsql_admin',

    // PHASE-9C §2 (P9C-1, P9C-2): explicit read-replica reads (ReplicaDb). Empty DB_REPLICA_HOST = every read on the primary.
    // The replica connections are `pgsql_replica` (app role, RLS) and `pgsql_admin_replica` (platform role).
    'replica_connection' => 'pgsql_replica',
    'admin_replica_connection' => 'pgsql_admin_replica',
    'replica' => [
        // A replica further behind than this (seconds) is not used.
        'max_lag_seconds' => (float) env('DB_REPLICA_MAX_LAG_SECONDS', 10),
        // How long a healthy verdict is reused (≤ 5 s), and how long reads stay on the primary after a failure.
        'health_ttl_seconds' => 5,
        'backoff_seconds' => 30,
    ],

    // PHASE-9C §3.1: lock_timeout of the audit_logs partitioning migration (Postgres interval text).
    'audit_partition_lock_timeout' => env('AUDIT_PARTITION_LOCK_TIMEOUT', '10s'),

];
