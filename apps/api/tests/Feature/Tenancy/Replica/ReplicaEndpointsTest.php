<?php

declare(strict_types=1);

namespace Tests\Feature\Tenancy\Replica;

use App\Domain\Tenancy\Replica\PgReplicaProbe;
use App\Domain\Tenancy\Replica\ReplicaHealth;
use App\Domain\Tenancy\Replica\ReplicaProbe;
use App\Domain\Tenancy\Support\AuditLogger;
use App\Domain\Tenancy\Support\ReplicaDb;
use Illuminate\Database\Events\QueryExecuted;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\PlatformStaffFixtures;
use Tests\Support\ReplicaFixtures;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9C §2.2 / AC 1 (S378, S379): the allowlisted endpoints read from a healthy replica, give the same response from
 * the primary when the replica is unreachable, lagging or failing, and stay tenant-isolated throughout. §2.3: the replica
 * gauges and the fallback counter in /internal/metrics. Replica SIMULATED (ReplicaFixtures).
 */
#[Group('scale')]
#[Group('rls')]
#[Group('security')]
class ReplicaEndpointsTest extends TestCase
{
    use PlatformStaffFixtures, RefreshDatabase, ReplicaFixtures, RlsFixtures;

    private const TOKEN = 'metrics-token-0123456789abcdef0123456789';

    /** @var array<string, int> */
    private array $queries = [];

    protected function setUp(): void
    {
        parent::setUp();
        $this->requireRls();
        Event::listen(QueryExecuted::class, function (QueryExecuted $e): void {
            if (str_starts_with($e->sql, "select set_config('app.")) {
                return; // RlsSession keeping an open replica session's GUCs in step is not a read
            }
            $this->queries[$e->connectionName] = ($this->queries[$e->connectionName] ?? 0) + 1;
        });
    }

    /** Two requests: the first one may write (last_active_at, at most every 15 min) and so reads the primary. */
    private function twice(callable $request): TestResponse
    {
        $request();
        $this->queries = [];

        return $request();
    }

    private function onReplica(): int
    {
        return ($this->queries[ReplicaDb::appConnection()] ?? 0) + ($this->queries[ReplicaDb::adminConnection()] ?? 0);
    }

    public function test_merchant_audit_log_and_reports_read_the_replica_and_stay_isolated(): void
    {
        $shops = $this->twoTenantsWithOrders();
        foreach (['a', 'b'] as $k) {
            $this->inTenant($shops[$k]['tenant'], fn () => app(AuditLogger::class)->log('replica.marker_'.$k, system: true));
        }
        $list = fn (string $k) => $this->flushHeaders()->withHeaders($shops[$k]['headers'])->getJson('/api/v1/audit-logs?filter[action]=replica.*');
        $sales = fn (string $k) => $this->flushHeaders()->withHeaders($shops[$k]['headers'])->getJson("/api/v1/stores/{$shops[$k]['store']->id}/reports/sales");

        $this->noReplica();
        $primary = ['list' => $this->twice(fn () => $list('a'))->assertOk()->json(), 'sales' => $sales('a')->assertOk()->json('data')];
        $this->assertSame(0, $this->onReplica());

        $this->app['cache']->flush(); // reports are cached 120 s per tenant
        $this->useReplica();
        $replicaList = $this->twice(fn () => $list('a'))->assertOk();
        $this->assertGreaterThan(0, $this->queries[ReplicaDb::appConnection()] ?? 0, 'the list was read from the replica');
        $this->assertSame($primary['list'], $replicaList->json());
        $this->assertSame(['replica.marker_a'], array_column($replicaList->json('data'), 'action'));
        $this->assertSame(['replica.marker_b'], array_column($list('b')->assertOk()->json('data'), 'action'), 'tenant B on the same replica session');

        $this->queries = [];
        $this->assertSame($primary['sales'], $sales('a')->assertOk()->json('data'));
        $this->assertGreaterThan(0, $this->queries[ReplicaDb::appConnection()] ?? 0, 'the report was built on the replica');
        $sales('b')->assertOk();

        // Replica stopped / lagging: same answers from the primary, no user-visible error.
        foreach (['unreachable' => ReplicaHealth::unreachable(), 'lagging' => new ReplicaHealth(true, true, false, null, 60.0)] as $reason => $health) {
            $this->app['cache']->flush(); // report cache (and the metric store, also on the array cache in tests)
            $this->useReplica($health);
            $this->queries = [];
            $this->assertSame($primary['list'], $list('a')->assertOk()->json());
            $this->assertSame($primary['sales'], $sales('a')->assertOk()->json('data'));
            $this->assertSame(0, $this->onReplica(), $reason);
            $this->assertArrayHasKey($reason, $this->fallbacks());
            $this->assertSame(2, array_sum($this->fallbacks()), 'one per read (the first may count as after_write: last_active_at)');
        }

        // The replica session dies after a healthy verdict: retried once on the primary.
        $this->useReplica(host: '127.0.0.1');
        config(['database.connections.'.ReplicaDb::appConnection().'.port' => '1']);
        DB::purge(ReplicaDb::appConnection());
        $this->assertSame($primary['list'], $this->twice(fn () => $list('a'))->assertOk()->json());
        $this->assertGreaterThanOrEqual(1, $this->fallbacks()['read_error'] ?? 0, 'the failed read, then the back-off');
    }

    public function test_admin_audit_log_and_analytics_read_the_replica_as_the_platform_role(): void
    {
        $staff = $this->staffUser();
        $shops = $this->twoTenantsWithOrders();
        $admin = fn (string $uri) => $this->flushHeaders()->asAdminSurface()->withHeaders($this->adminHeaders($staff))->getJson('/api/v1/admin/'.$uri);

        $this->noReplica();
        $primary = [
            'audit' => $this->twice(fn () => $admin('audit-logs?per_page=50'))->assertOk()->json(),
            'tenant' => $admin("tenants/{$shops['a']['tenant']->id}/audit-logs")->assertOk()->json(),
            'overview' => $admin('analytics/overview')->assertOk()->json(),
            'metrics' => $admin("tenants/{$shops['a']['tenant']->id}/metrics")->assertOk()->json(),
        ];
        $this->assertNotEmpty($primary['audit']['data']);

        $this->app['cache']->flush();
        $this->useReplica();
        $this->assertSame($primary['audit'], $this->twice(fn () => $admin('audit-logs?per_page=50'))->assertOk()->json());
        $this->assertGreaterThan(0, $this->queries[ReplicaDb::adminConnection()] ?? 0);
        $this->assertSame($primary['tenant'], $admin("tenants/{$shops['a']['tenant']->id}/audit-logs")->assertOk()->json());
        $this->queries = [];
        $this->assertSame($primary['overview'], $admin('analytics/overview')->assertOk()->json());
        $this->assertSame($primary['metrics'], $admin("tenants/{$shops['a']['tenant']->id}/metrics")->assertOk()->json());
        $this->assertGreaterThan(0, $this->queries[ReplicaDb::adminConnection()] ?? 0, 'analytics read on the replica');
        $this->assertSame(0, $this->queries[ReplicaDb::appConnection()] ?? 0, 'platform reads never use the app-role replica');
    }

    public function test_metrics_show_replica_gauges_only_when_configured_and_never_fail(): void
    {
        config(['observability.metrics_token' => self::TOKEN]);
        $scrape = fn () => $this->call('GET', '/api/v1/internal/metrics', [], [], [], ['HTTP_AUTHORIZATION' => 'Bearer '.self::TOKEN])->assertOk()->getContent();

        $this->noReplica();
        $body = (string) $scrape();
        $this->assertStringNotContainsString('storeplix_db_replica', $body);
        $this->assertMatchesRegularExpression('/^storeplix_audit_partition_months_ahead [3-9]\d*$/m', $body);
        $this->assertMatchesRegularExpression('/^storeplix_audit_default_partition_rows 0$/m', $body);

        $this->useReplica(new ReplicaHealth(true, true, false, true, 2.5));
        $body = (string) $scrape();
        $this->assertStringContainsString("storeplix_db_replica_up 1\n", $body);
        $this->assertStringContainsString("storeplix_db_replica_lag_seconds 2.5\n", $body);

        $this->useReplica(ReplicaHealth::unreachable());
        app(ReplicaDb::class)->tenantRead(fn ($c) => $c);
        $body = (string) $scrape();
        $this->assertStringContainsString("storeplix_db_replica_up 0\n", $body);
        $this->assertStringNotContainsString("\nstoreplix_db_replica_lag_seconds ", $body, 'absent when unknown');
        $this->assertStringContainsString('storeplix_db_replica_fallbacks_total{reason="unreachable"} 1', $body);
        $this->assertDoesNotMatchRegularExpression('/storeplix_db_replica[^\n]*(tenant|host|01[0-9a-z]{24})/', $body, 'no tenant or host labels');

        // The real probe against a dead address: the scrape still answers, quickly.
        $this->useReplica(host: '127.0.0.1');
        $this->app->bind(ReplicaProbe::class, PgReplicaProbe::class);
        config(['database.connections.'.ReplicaDb::adminConnection().'.port' => '1']);
        $this->app->forgetInstance(ReplicaDb::class);
        app(ReplicaDb::class)->forget();
        $started = microtime(true);
        $this->assertStringContainsString("storeplix_db_replica_up 0\n", (string) $scrape());
        $this->assertLessThan(5.0, microtime(true) - $started);
    }
}
