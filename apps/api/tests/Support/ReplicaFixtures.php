<?php

declare(strict_types=1);

namespace Tests\Support;

use App\Domain\Tenancy\Replica\ReplicaHealth;
use App\Domain\Tenancy\Replica\ReplicaProbe;
use App\Domain\Tenancy\Support\ReplicaDb;
use App\Support\Observability\Keys;
use App\Support\Observability\Metrics\MetricsRegistry;
use App\Support\Observability\Store\ObservabilityStore;
use Illuminate\Support\Facades\DB;

/**
 * PHASE-9C §2 test helpers. SIMULATED replica: `pgsql_replica` / `pgsql_admin_replica` point at the test database itself
 * (same server, same data, read-only sessions, the real app / admin roles and RLS) and the health verdict comes from
 * FakeReplicaProbe. Real streaming replication (lag, replay, restart) is INFRA's compose `replica` profile.
 */
trait ReplicaFixtures
{
    protected FakeReplicaProbe $probe;

    protected function useReplica(?ReplicaHealth $health = null, ?string $host = null): FakeReplicaProbe
    {
        $app = config('database.connections.'.config('database.default'));
        $admin = config('database.connections.'.config('tenancy.admin_connection'));
        foreach ([ReplicaDb::appConnection() => $app, ReplicaDb::adminConnection() => $admin] as $name => $source) {
            config(["database.connections.{$name}" => array_merge((array) config("database.connections.{$name}"), [
                'host' => $host ?? $source['host'], 'port' => $source['port'], 'database' => $source['database'],
                'username' => $source['username'], 'password' => $source['password'],
            ])]);
            DB::purge($name);
        }
        $this->probe = new FakeReplicaProbe($health ?? FakeReplicaProbe::healthy());
        $this->app->instance(ReplicaProbe::class, $this->probe);
        $this->app->forgetInstance(ReplicaDb::class);
        app(ReplicaDb::class)->forget();
        app(ReplicaDb::class)->boundary(); // fixtures written so far belong to "an earlier request"

        return $this->probe;
    }

    protected function noReplica(): void
    {
        foreach ([ReplicaDb::appConnection(), ReplicaDb::adminConnection()] as $name) {
            config(["database.connections.{$name}.host" => '']);
            DB::purge($name);
        }
        $this->app->forgetInstance(ReplicaDb::class);
    }

    /** @return array<string, int> reason => count */
    protected function fallbacks(): array
    {
        $out = [];
        foreach (app(ObservabilityStore::class)->hash(Keys::metric(MetricsRegistry::REPLICA_FALLBACKS)) as $labels => $n) {
            $out[substr((string) $labels, strlen('reason='))] = (int) $n;
        }
        ksort($out);

        return $out;
    }
}
