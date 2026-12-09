<?php

/*
 * Store Plix — the API's replica code against a LIVE standby (PHASE-9C-CONTRACT §2.1, §7.2 AC 1; CI job `replica-api`).
 * The Pest `scale` group fakes the probe; this script boots the real application and uses the real PgReplicaProbe and
 * ReplicaDb against the `replica` compose profile.
 *
 *   cd apps/api && php ../../infrastructure/replica/tests/api-live-check.php healthy   # standby up and streaming
 *   cd apps/api && php ../../infrastructure/replica/tests/api-live-check.php down      # standby stopped
 *
 * Env: the usual DB_* (primary, app role) / DB_ADMIN_*, DB_REPLICA_HOST, DB_REPLICA_PORT. Prints one line per check,
 * never a credential. Exit 0 = every check passed.
 */

declare(strict_types=1);

use App\Domain\Tenancy\Replica\PgReplicaProbe;
use App\Domain\Tenancy\Support\ReplicaDb;
use Illuminate\Contracts\Console\Kernel;
use Illuminate\Support\Facades\DB;

$expect = $argv[1] ?? 'healthy';
if (! in_array($expect, ['healthy', 'down'], true)) {
    fwrite(STDERR, "usage: api-live-check.php healthy|down\n");
    exit(2);
}

require getcwd().'/vendor/autoload.php';
$app = require getcwd().'/bootstrap/app.php';
$app->make(Kernel::class)->bootstrap();

$fail = 0;
$check = function (bool $ok, string $what) use (&$fail): void {
    printf("%s %s\n", $ok ? 'ok  ' : 'FAIL', $what);
    $fail |= $ok ? 0 : 1;
};

$replica = $app->make(ReplicaDb::class);
$check($replica->configured(), 'ReplicaDb is configured (DB_REPLICA_HOST set, pgsql)');

$maxLag = (float) config('tenancy.replica.max_lag_seconds', 10);
$health = $app->make(PgReplicaProbe::class)->probe(ReplicaDb::adminConnection());
$verdict = $health->problem($maxLag) ?? 'healthy';
printf("probe: reachable=%s in_recovery=%s streaming=%s caught_up=%s lag=%s verdict=%s\n",
    var_export($health->reachable, true), var_export($health->inRecovery, true), var_export($health->streaming, true),
    var_export($health->caughtUp, true), var_export($health->lagSeconds(), true), $verdict);

// Which server answered: the standby is in recovery, the primary is not.
$inRecovery = fn (?string $c): bool => (bool) DB::connection($c)->selectOne('select pg_is_in_recovery() as r')->r;

if ($expect === 'healthy') {
    $check($health->reachable && $health->inRecovery === true, 'the real probe reaches a standby in recovery');
    $check($health->streaming === true, 'storeplix_admin sees the WAL receiver streaming (pg_read_all_stats)');
    $check($verdict === 'healthy', "an idle primary is not lag (verdict {$verdict}, lag ".var_export($health->lagSeconds(), true).')');
    $check($replica->platformRead($inRecovery) === true, 'a platform read is served by the standby');
    $check($replica->tenantRead($inRecovery) === true, 'a tenant read is served by the standby');
    // No tenant context: the app role on the replica sees no tenant rows (RLS), while the primary has some.
    $primaryStores = (int) DB::connection(config('tenancy.admin_connection'))->table('stores')->count();
    $replicaStores = (int) $replica->tenantRead(fn (?string $c): int => DB::connection($c)->table('stores')->count());
    $check($primaryStores > 0 && $replicaStores === 0, "no tenant = no rows on the replica (primary {$primaryStores}, replica {$replicaStores})");
    try {
        DB::connection(ReplicaDb::adminConnection())->statement('create temporary table replica_write_probe (i int)');
        $check(false, 'a write through the replica connection is rejected');
    } catch (Throwable $e) {
        $check(str_contains($e->getMessage(), 'read-only'), 'a write through the replica connection is rejected (read-only)');
    }
} else {
    $check(! $health->reachable || $verdict !== 'healthy', "a stopped standby is not healthy (verdict {$verdict})");
    $check($health->lagSeconds() !== 0.0, 'a disconnected standby never reads as lag 0');
    $check($replica->platformRead($inRecovery) === false, 'with the standby down, the platform read falls back to the primary');
    $check($replica->tenantRead($inRecovery) === false, 'with the standby down, the tenant read falls back to the primary');
}

echo $fail === 0 ? "api live replica check ({$expect}): PASS\n" : "api live replica check ({$expect}): FAIL\n";
exit($fail);
