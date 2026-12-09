<?php

declare(strict_types=1);

namespace Tests\Feature\Tenancy\Replica;

use App\Domain\Stores\Models\Store;
use App\Domain\Tenancy\Database\RlsSession;
use App\Domain\Tenancy\Models\Tenant;
use App\Domain\Tenancy\Replica\PgReplicaProbe;
use App\Domain\Tenancy\Replica\ReplicaHealth;
use App\Domain\Tenancy\Support\ReplicaDb;
use App\Domain\Tenancy\TenantContext;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\FakeReplicaProbe;
use Tests\Support\ReplicaFixtures;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9C §2.1 / §7 (S378, S379): every fallback to the primary, the lag rules, read-only replica sessions, the retry
 * rule and tenant isolation on the replica connection (tenant A, tenant B, no tenant, reconnect, tenant switch, reset).
 * Runs with the api-rls setup (real app / admin roles, RLS forced). The replica is SIMULATED (ReplicaFixtures): a
 * second read-only connection to the test database, with a controllable health probe.
 */
#[Group('scale')]
#[Group('rls')]
#[Group('security')]
class ReplicaDbTest extends TestCase
{
    use RefreshDatabase, ReplicaFixtures, RlsFixtures;

    protected function setUp(): void
    {
        parent::setUp();
        $this->requireRls();
    }

    private function replica(): ReplicaDb
    {
        return app(ReplicaDb::class);
    }

    /** @return list<string|null> the connection each read was given */
    private function reads(int $n = 1, bool $platform = false): array
    {
        $out = [];
        for ($i = 0; $i < $n; $i++) {
            $out[] = $platform ? $this->replica()->platformRead(fn (?string $c) => $c) : $this->replica()->tenantRead(fn (?string $c) => $c);
        }

        return $out;
    }

    private function auditRow(?string $tenantId, string $action = 'replica.probe'): string
    {
        $id = strtolower((string) Str::ulid());
        DB::connection((string) config('tenancy.owner_connection'))->table('audit_logs')
            ->insert(['id' => $id, 'tenant_id' => $tenantId, 'actor_type' => 'system', 'action' => $action, 'created_at' => now()]);

        return $id;
    }

    public function test_no_replica_configured_reads_the_primary_and_records_nothing(): void
    {
        $this->noReplica();
        $this->assertFalse($this->replica()->configured());
        $this->assertSame([null], $this->reads());
        $this->assertSame(['pgsql_admin'], $this->reads(platform: true));
        $this->assertNull($this->replica()->status());
        $this->assertSame([], $this->fallbacks());
    }

    public function test_a_healthy_replica_serves_tenant_and_platform_reads_read_only(): void
    {
        $probe = $this->useReplica();
        $this->assertSame([ReplicaDb::appConnection(), ReplicaDb::appConnection()], $this->reads(2));
        $this->assertSame([ReplicaDb::adminConnection()], $this->reads(platform: true));
        $this->assertSame(1, $probe->calls, 'the healthy verdict is reused');

        foreach ([ReplicaDb::appConnection() => 'storeplix_app', ReplicaDb::adminConnection() => 'storeplix_admin'] as $name => $role) {
            $row = DB::connection($name)->selectOne("select current_user as u, current_setting('default_transaction_read_only') as ro");
            $this->assertSame([$role, 'on'], [$row->u, $row->ro], $name);
        }
        $this->assertSame([], $this->fallbacks());
    }

    public function test_healthy_verdict_lives_at_most_5_seconds_and_a_failure_backs_off_30(): void
    {
        $probe = $this->useReplica();
        $this->reads();
        $this->travel(4)->seconds();
        $this->reads();
        $this->assertSame(1, $probe->calls);
        $this->travel(2)->seconds();
        $this->reads();
        $this->assertSame(2, $probe->calls, 're-probed after 5 s');

        $probe->health = ReplicaHealth::unreachable();
        $this->travel(6)->seconds();
        $this->assertSame([null, null], $this->reads(2));
        $this->assertSame(3, $probe->calls);
        $probe->health = FakeReplicaProbe::healthy();
        $this->travel(29)->seconds();
        $this->assertSame([null], $this->reads(), 'still backing off');
        $this->assertSame(3, $probe->calls);
        $this->travel(2)->seconds();
        $this->assertSame([ReplicaDb::appConnection()], $this->reads());
        $this->assertSame(4, $probe->calls);
        $this->assertSame(['unreachable' => 3], $this->fallbacks());
    }

    public function test_every_health_problem_falls_back_with_its_reason(): void
    {
        $cases = [
            'unreachable' => ReplicaHealth::unreachable(),
            'not_standby' => new ReplicaHealth(true, false, null, null, null),
            'lagging' => new ReplicaHealth(true, true, false, true, 11.0),
            'lag_unknown' => new ReplicaHealth(true, true, false, null, null),
        ];
        foreach ($cases as $reason => $health) {
            $this->useReplica($health);
            $this->assertSame([null], $this->reads(), $reason);
            $this->assertSame(1, $this->fallbacks()[$reason] ?? 0, $reason);
        }
        $this->useReplica(new ReplicaHealth(true, true, false, true, 9.5));
        $this->assertSame([ReplicaDb::appConnection()], $this->reads(), 'within DB_REPLICA_MAX_LAG_SECONDS (10)');
        config(['tenancy.replica.max_lag_seconds' => 5]);
        $this->useReplica(new ReplicaHealth(true, true, false, true, 9.5));
        $this->assertSame([null], $this->reads());
    }

    /** §7: an idle primary is not lag; a disconnected standby is never 0; unknown is unhealthy. */
    public function test_lag_rules(): void
    {
        $idle = new ReplicaHealth(true, true, true, true, 3600.0);
        $this->assertSame(0.0, $idle->lagSeconds());
        $this->assertNull($idle->problem(10));

        $disconnected = new ReplicaHealth(true, true, true, null, 3600.0); // caught up with what it received, no receiver
        $this->assertSame(3600.0, $disconnected->lagSeconds());
        $this->assertSame('lagging', $disconnected->problem(10));
        $this->assertSame(3600.0, (new ReplicaHealth(true, true, true, false, 3600.0))->lagSeconds(), 'receiver not streaming');

        $neverReplayed = new ReplicaHealth(true, true, false, null, null);
        $this->assertNull($neverReplayed->lagSeconds());
        $this->assertSame('lag_unknown', $neverReplayed->problem(10));
        $this->assertNull((new ReplicaHealth(true, false, true, true, 0.0))->lagSeconds(), 'a primary has no replica lag');
    }

    public function test_reads_inside_a_transaction_or_after_a_write_use_the_primary(): void
    {
        $this->useReplica();
        DB::beginTransaction();
        try {
            $this->assertSame([null], $this->reads());
        } finally {
            DB::rollBack();
        }
        DB::connection('pgsql_admin')->transaction(fn () => $this->assertSame([null], $this->reads()));
        $this->assertSame([ReplicaDb::appConnection()], $this->reads());

        Tenant::query()->create(['name' => 'Writes first']); // this request / job has written
        $this->assertSame([null], $this->reads());
        $this->replica()->boundary(); // the next request / job
        $this->assertSame([ReplicaDb::appConnection()], $this->reads());

        DB::connection('pgsql_admin')->table('platform_counters')->insertOrIgnore(['key' => 'replica_test', 'value' => 1]);
        $this->assertSame(['pgsql_admin'], $this->reads(platform: true), 'a platform write counts too');
        $this->assertSame(['after_write' => 2, 'in_transaction' => 2], $this->fallbacks());

        // GUC writes (tenant switch, reset) are not writes.
        $this->replica()->boundary();
        app(TenantContext::class)->set(Tenant::query()->firstOrFail());
        app(RlsSession::class)->setUser(null);
        app(RlsSession::class)->reset();
        $this->assertSame([ReplicaDb::appConnection()], $this->reads());
    }

    public function test_a_failed_replica_session_is_retried_once_on_the_primary(): void
    {
        $this->useReplica(host: '127.0.0.1'); // healthy verdict, but nothing listens there inside the test container
        config(['database.connections.'.ReplicaDb::appConnection().'.port' => '1']);
        DB::purge(ReplicaDb::appConnection());
        $seen = [];
        $result = $this->replica()->tenantRead(function (?string $c) use (&$seen) {
            $seen[] = $c;

            return DB::connection($c)->selectOne('select 42 as n')->n;
        });
        $this->assertSame(42, (int) $result);
        $this->assertSame([ReplicaDb::appConnection(), null], $seen);
        $this->assertSame(['read_error' => 1], $this->fallbacks());
        $this->assertSame([null], $this->reads(), 'backs off after the failure');
    }

    public function test_other_errors_are_thrown_and_writes_through_the_replica_fail(): void
    {
        $this->useReplica();
        $calls = 0;
        $this->assertSame('42601', $this->sqlState(function () use (&$calls) {
            $this->replica()->tenantRead(function (?string $c) use (&$calls) {
                $calls++;

                return DB::connection($c)->select('selec 1');
            });
        }));
        $this->assertSame(1, $calls, 'a query error is not swallowed or retried');

        $id = strtolower((string) Str::ulid());
        $state = $this->sqlState(function () use (&$calls, $id) {
            $this->replica()->platformRead(function (?string $c) use (&$calls, $id) {
                $calls++;

                return DB::connection($c)->table('platform_counters')->insert(['key' => 'replica_'.$id, 'value' => 1]);
            });
        });
        $this->assertSame('25006', $state, 'read-only session');
        $this->assertSame(2, $calls, 'never retried on the primary');
        $this->assertSame(0, DB::connection('pgsql_admin')->table('platform_counters')->where('key', 'replica_'.$id)->count());
        $this->assertSame([], $this->fallbacks());
    }

    /** S378: the replica connection carries the tenant GUC before its first query, after reconnects and switches. */
    public function test_replica_tenant_reads_are_isolated(): void
    {
        $this->useReplica();
        [$a, $b] = [Tenant::query()->create(['name' => 'Rep A']), Tenant::query()->create(['name' => 'Rep B'])];
        $rowA = $this->auditRow((string) $a->id);
        $rowB = $this->auditRow((string) $b->id);
        $this->replica()->boundary();
        $context = app(TenantContext::class);
        $ids = fn () => $this->replica()->tenantRead(function (?string $c) {
            $this->assertSame(ReplicaDb::appConnection(), $c);

            return DB::connection($c)->table('audit_logs')->where('action', 'replica.probe')->pluck('id')->all();
        });
        $guc = fn () => (string) DB::connection(ReplicaDb::appConnection())->selectOne("select current_setting('app.tenant_id', true) as t")->t;

        DB::purge(ReplicaDb::appConnection()); // first query on a fresh session
        $this->assertSame([], $ids(), 'no tenant context = no rows');
        $context->set($a);
        $this->assertSame([$rowA], $ids());
        DB::purge(ReplicaDb::appConnection());
        $this->assertSame([$rowA], $ids(), 'a new session gets the tenant before its first query');
        DB::connection(ReplicaDb::appConnection())->disconnect();
        $this->assertSame([$rowA], $ids(), 'reconnect');
        DB::connection(ReplicaDb::appConnection())->reconnect();
        $this->assertSame((string) $a->id, $guc());

        $context->set($b);
        $this->assertSame([$rowB], $ids(), 'tenant switch');
        $this->assertSame([$rowA], $context->run($a, $ids));
        $this->assertSame([$rowB], $ids(), 'run() restores');

        // Request / job boundary: the previous tenant never leaks.
        $context->clear();
        app(RlsSession::class)->reset();
        $this->assertSame('', $guc());
        $this->assertSame([], $ids());
        $this->get('/up');
        $this->assertSame('', $guc(), 'ResetDatabaseTenant clears it at request start');

        // The Eloquent tenant scope still applies on the replica.
        $context->set($a);
        $sql = $this->replica()->tenantRead(fn (?string $c) => Store::on($c)->toSql());
        $this->assertStringContainsString('"tenant_id" = ?', $sql);
    }

    public function test_the_real_probe_sees_a_primary_and_an_unreachable_host(): void
    {
        $this->useReplica();
        $probe = app(PgReplicaProbe::class);
        $health = $probe->probe(ReplicaDb::adminConnection());
        $this->assertTrue($health->reachable);
        $this->assertFalse($health->inRecovery, 'the test database is a primary');
        $this->assertSame('not_standby', $health->problem(10));

        config(['database.connections.'.ReplicaDb::adminConnection().'.host' => '127.0.0.1', 'database.connections.'.ReplicaDb::adminConnection().'.port' => '1']);
        DB::purge(ReplicaDb::adminConnection());
        $started = microtime(true);
        $this->assertFalse($probe->probe(ReplicaDb::adminConnection())->reachable);
        $this->assertLessThan(3.0, microtime(true) - $started);
    }

    public function test_no_connection_uses_read_write_arrays(): void
    {
        foreach ((array) config('database.connections') as $name => $connection) {
            $this->assertArrayNotHasKey('read', (array) $connection, $name);
            $this->assertArrayNotHasKey('write', (array) $connection, $name);
        }
        foreach ([ReplicaDb::appConnection(), ReplicaDb::adminConnection()] as $name) {
            $this->assertSame(['default_transaction_read_only' => 'on'], config("database.connections.{$name}.server_options"));
            $this->assertLessThanOrEqual(2, config("database.connections.{$name}.options")[\PDO::ATTR_TIMEOUT]);
        }
        $this->assertSame(config('database.connections.pgsql.username'), config('database.connections.'.ReplicaDb::appConnection().'.username'));
        $this->assertSame(config('database.connections.pgsql_admin.username'), config('database.connections.'.ReplicaDb::adminConnection().'.username'));
    }
}
