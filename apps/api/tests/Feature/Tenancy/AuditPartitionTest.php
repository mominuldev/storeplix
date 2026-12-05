<?php

declare(strict_types=1);

namespace Tests\Feature\Tenancy;

use App\Domain\Backups\Restore\RestoreVerifier;
use App\Domain\Tenancy\Console\EnsureAuditPartitions;
use App\Domain\Tenancy\Database\AuditPartitions;
use App\Domain\Tenancy\Models\Tenant;
use App\Domain\Tenancy\Support\AuditLogger;
use App\Domain\Tenancy\Support\PlatformDb;
use Carbon\CarbonImmutable;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9C §3 (P9C-3 – P9C-5, S380 – S382): audit_logs partitioned by month on Postgres. Structure tests run on any
 * Postgres (api-postgres: superuser, inside the test transaction); role / privilege tests need the api-rls setup (app,
 * admin and owner roles). sqlite keeps the plain table (AuditPartitionSqliteTest).
 */
#[Group('scale')]
#[Group('rls')]
#[Group('security')]
class AuditPartitionTest extends TestCase
{
    use RefreshDatabase, RlsFixtures;

    private function pgsql(): void
    {
        if (DB::connection()->getDriverName() !== 'pgsql') {
            $this->markTestSkipped('audit_logs partitions exist on Postgres only.');
        }
    }

    /** The schema owner (RLS mode) or the default connection (superuser / owner-run job). */
    private function owner(): ConnectionInterface
    {
        return $this->rlsActive() ? DB::connection((string) config('tenancy.owner_connection')) : DB::connection();
    }

    private function partitionOf(string $id): string
    {
        return (string) $this->owner()->selectOne('select tableoid::regclass::text as p from audit_logs where id = ?', [$id])->p;
    }

    private function insertAt(CarbonImmutable $at, ?string $tenantId = null, string $action = 'test.partition'): string
    {
        $id = strtolower((string) Str::ulid());
        $this->owner()->table('audit_logs')->insert(['id' => $id, 'tenant_id' => $tenantId, 'actor_type' => 'system', 'action' => $action,
            'created_at' => $at->utc()->format('Y-m-d H:i:s')]);

        return $id;
    }

    private static function monthStart(int $offset): CarbonImmutable
    {
        return CarbonImmutable::now('UTC')->startOfMonth()->addMonthsNoOverflow($offset);
    }

    public function test_parent_keeps_columns_indexes_fk_and_check(): void
    {
        $this->pgsql();
        $db = $this->owner();
        $this->assertTrue(AuditPartitions::isPartitioned($db));
        $this->assertSame('RANGE (created_at)', $db->selectOne("select pg_get_partkeydef('audit_logs'::regclass) as k")->k);

        $columns = collect($db->select("select a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) as def
            from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
            where a.attrelid = 'audit_logs'::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum"))
            ->map(fn ($c) => [$c->attname, $c->type, (bool) $c->attnotnull, $c->def])->all();
        $this->assertSame([
            ['id', 'character(26)', true, null],
            ['tenant_id', 'character(26)', false, null],
            ['actor_type', 'character varying(32)', false, null],
            ['actor_id', 'character varying(26)', false, null],
            ['action', 'character varying(100)', true, null],
            ['subject_type', 'character varying(100)', false, null],
            ['subject_id', 'character varying(26)', false, null],
            ['ip', 'character varying(45)', false, null],
            ['meta', 'json', false, null],
            ['created_at', 'timestamp(0) without time zone', true, 'CURRENT_TIMESTAMP'],
            ['user_agent', 'character varying(255)', false, null],
            // PHASE-9D §4.1 (9d-B): request_id + the hash-chain columns, nullable, no default (metadata-only add).
            ['request_id', 'character varying(64)', false, null],
            ['chain_key', 'character varying(26)', false, null],
            ['chain_seq', 'bigint', false, null],
            ['prev_hash', 'character(64)', false, null],
            ['row_hash', 'character(64)', false, null],
            ['hash_version', 'smallint', false, null],
            ['sealed_at', 'timestamp(0) with time zone', false, null],
        ], $columns, 'exactly the pre-9c columns (+ the 9d-B chain columns), types, defaults and nullability');

        $indexes = collect($db->select("select i.relname, pg_get_indexdef(i.oid) as def from pg_index x join pg_class i on i.oid = x.indexrelid
            where x.indrelid = 'audit_logs'::regclass order by 1"))->pluck('def', 'relname')->all();
        $this->assertSame([
            'audit_logs_action_created_at_index', 'audit_logs_actor_id_created_at_index', 'audit_logs_chain_order_index', 'audit_logs_pkey',
            'audit_logs_subject_type_subject_id_index', 'audit_logs_tenant_id_action_created_at_index',
            'audit_logs_tenant_id_actor_id_created_at_index', 'audit_logs_tenant_id_created_at_index', 'audit_logs_unsealed_index',
        ], array_keys($indexes));
        $this->assertStringContainsString('(id, created_at)', $indexes['audit_logs_pkey']);
        $this->assertStringContainsString('(tenant_id, created_at)', $indexes['audit_logs_tenant_id_created_at_index']);

        $constraints = collect($db->select("select conname, contype, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'audit_logs'::regclass"))->keyBy('conname');
        $this->assertSame('FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE SET NULL', $constraints['audit_logs_tenant_id_foreign']->def);
        $this->assertStringContainsString("'automation'", $constraints['audit_logs_actor_type_check']->def);
        $this->assertSame('PRIMARY KEY (id, created_at)', $constraints['audit_logs_pkey']->def);

        // Every partition has the same 9 indexes (7 + the 9d-B sealer / chain-order; attached, not duplicated) and one
        // inherited FK (validated, not a copy).
        foreach (AuditPartitions::partitions($db) as $partition) {
            $this->assertSame(9, (int) $db->selectOne('select count(*) as n from pg_index where indrelid = ?::regclass', [$partition])->n, $partition);
            $fks = $db->select("select convalidated, conparentid <> 0 as inherited from pg_constraint where conrelid = ?::regclass and contype = 'f'", [$partition]);
            $this->assertCount(1, $fks, $partition);
            $this->assertTrue((bool) $fks[0]->convalidated && (bool) $fks[0]->inherited, $partition);
        }
        $this->assertSame(0, (int) $db->selectOne("select count(*) as n from pg_constraint where conrelid = 'audit_logs_legacy'::regclass and conname = 'audit_logs_legacy_bound'")->n, 'helper CHECK dropped');
    }

    public function test_rows_land_in_the_right_month_and_the_default_partition(): void
    {
        $this->pgsql();
        $next = self::monthStart(1);
        $ahead = self::monthStart(2);
        $ids = [
            'old' => $this->insertAt(CarbonImmutable::parse('2020-01-15 10:00:00', 'UTC')),
            'now' => $this->insertAt(CarbonImmutable::now('UTC')),
            'last_second' => $this->insertAt($next->subSecond()),
            'boundary' => $this->insertAt($next),
            'ahead' => $this->insertAt($ahead->addDays(3)),
            'far' => $this->insertAt(self::monthStart(30)),
        ];
        $this->assertSame('audit_logs_legacy', $this->partitionOf($ids['old']));
        $this->assertSame('audit_logs_legacy', $this->partitionOf($ids['now']), 'the legacy partition covers up to the first boundary after the migration');
        $this->assertSame('audit_logs_legacy', $this->partitionOf($ids['last_second']));
        $this->assertSame('audit_logs_'.$next->format('Y_m'), $this->partitionOf($ids['boundary']));
        $this->assertSame('audit_logs_'.$ahead->format('Y_m'), $this->partitionOf($ids['ahead']));
        $this->assertSame('audit_logs_default', $this->partitionOf($ids['far']), 'never fails an insert');
        $this->assertSame(6, $this->owner()->table('audit_logs')->whereIn('id', array_values($ids))->count());

        $status = AuditPartitions::status($this->owner());
        $this->assertGreaterThanOrEqual(3, $status['months_ahead']);
        $this->assertSame(1, $status['default_rows']);
    }

    /** S380: neither role may touch a partition directly; the parent's policies keep isolation and append-only. */
    public function test_direct_partition_access_is_denied_and_the_parent_isolates(): void
    {
        $this->requireRls();
        [$a, $b] = [Tenant::query()->create(['name' => 'Part A']), Tenant::query()->create(['name' => 'Part B'])];
        $next = self::monthStart(1);
        $rowA1 = $this->insertAt(CarbonImmutable::parse('2026-01-10', 'UTC'), (string) $a->id);
        $rowA2 = $this->insertAt($next->addDay(), (string) $a->id);
        $this->insertAt($next->addDay(), (string) $b->id);

        $partition = 'audit_logs_'.$next->format('Y_m');
        foreach (['app' => DB::connection(), 'admin' => DB::connection((string) config('tenancy.admin_connection'))] as $who => $db) {
            foreach (['audit_logs_legacy', $partition, 'audit_logs_default'] as $p) {
                $this->assertSame('42501', $this->sqlState(fn () => $db->select("select count(*) from {$p}")), "{$who} SELECT {$p}");
                $this->assertSame('42501', $this->sqlState(fn () => $db->insert("insert into {$p} (id, action, created_at) values (?, 'x', ?)",
                    [strtolower((string) Str::ulid()), $next->addDay()->format('Y-m-d H:i:s')])), "{$who} INSERT {$p}");
            }
        }

        // Parent: tenant A sees its rows in both partitions only; no tenant = no rows; append-only for the app role.
        $this->assertEqualsCanonicalizing([$rowA1, $rowA2], $this->inTenant($a, fn () => DB::table('audit_logs')->where('action', 'test.partition')->pluck('id')->all()));
        $this->assertSame(0, DB::table('audit_logs')->count());
        $this->inTenant($a, function () use ($b) {
            $this->assertSame('42501', $this->sqlState(fn () => DB::update("update audit_logs set action = 'tampered'")));
            $this->assertSame('42501', $this->sqlState(fn () => DB::delete('delete from audit_logs')));
            $this->assertSame('42501', $this->sqlState(fn () => DB::table('audit_logs')->insert(['id' => strtolower((string) Str::ulid()),
                'tenant_id' => $b->id, 'action' => 'x', 'created_at' => now()])), 'WITH CHECK: never into another tenant');
        });
        // The admin role keeps its parent privileges (as before 9c) and reads every row through the parent.
        $admin = DB::connection((string) config('tenancy.admin_connection'));
        $this->assertSame(3, $admin->table('audit_logs')->where('action', 'test.partition')->count());
        // AuditLogger (create through the parent) still works, also on the platform connection.
        $this->inTenant($a, fn () => app(AuditLogger::class)->log('test.logger', system: true));
        app(AuditLogger::class)->log('test.logger', tenantId: false, system: true, connection: (string) config('tenancy.admin_connection'));
        $this->assertSame(2, $admin->table('audit_logs')->where('action', 'test.logger')->count());
    }

    /** S382: bounded argument, fixed search_path, SECURITY DEFINER owned by the schema owner, EXECUTE for admin only. */
    public function test_definer_function_bounds_privileges_and_repeat_runs(): void
    {
        $this->pgsql();
        $db = $this->owner();
        $fn = $db->selectOne("select p.prosecdef, p.proconfig::text as config, pg_get_userbyid(p.proowner) as owner,
                has_function_privilege('storeplix_app', p.oid, 'EXECUTE') as app, has_function_privilege('storeplix_admin', p.oid, 'EXECUTE') as admin,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public
              from pg_proc p where p.oid = 'audit_logs_ensure_partitions(integer)'::regprocedure");
        $this->assertTrue((bool) $fn->prosecdef);
        $this->assertStringContainsString('search_path=pg_catalog, public, pg_temp', (string) $fn->config);
        $this->assertFalse((bool) $fn->app, 'the app role cannot run the definer function');
        $this->assertTrue((bool) $fn->admin);
        $this->assertFalse((bool) $fn->public);
        if ($this->rlsActive()) {
            $this->assertSame('storeplix_owner', $fn->owner);
            $this->assertSame('42501', $this->sqlState(fn () => DB::select('select audit_logs_ensure_partitions(3)')));
            foreach (['audit_logs_secure_partition(regclass)', 'audit_logs_partition_bounds()'] as $helper) {
                $this->assertFalse((bool) $db->selectOne("select has_function_privilege('storeplix_admin', ?::regprocedure, 'EXECUTE') as x", [$helper])->x, $helper);
            }
        }

        $admin = PlatformDb::connection(); // RLS mode: pgsql_admin; else the default connection (inside the test transaction)
        foreach ([0, 13, -1] as $bad) {
            $this->assertSame('22023', $this->sqlState(fn () => $admin->transaction(fn () => AuditPartitions::ensure($admin, $bad))), "months={$bad}");
        }
        $before = AuditPartitions::partitions($db);
        $this->assertSame(0, AuditPartitions::ensure($admin, 3), 'idempotent');
        $this->artisan('audit:ensure-partitions')->assertSuccessful();
        $this->artisan('audit:ensure-partitions', ['--months' => '13'])->assertExitCode(2);
        $this->artisan('audit:ensure-partitions', ['--months' => 'x'])->assertExitCode(2);
        $this->assertSame($before, AuditPartitions::partitions($db));

        // Four months ahead creates exactly one more partition, secured like the others.
        $fourth = 'audit_logs_'.self::monthStart(4)->format('Y_m');
        $this->assertSame(in_array($fourth, $before, true) ? 0 : 1, AuditPartitions::ensure($admin, 4));
        $p = $db->selectOne("select c.relrowsecurity and c.relforcerowsecurity as forced, has_table_privilege('storeplix_app', c.oid, 'SELECT') as app,
            has_table_privilege('storeplix_admin', c.oid, 'SELECT') as admin from pg_class c where c.relname = ?", [$fourth]);
        $this->assertTrue((bool) $p->forced);
        if ($this->rlsActive()) {
            $this->assertFalse((bool) $p->app);
            $this->assertFalse((bool) $p->admin);
        }
    }

    /** §3.2 / S381: a default-partition conflict creates, moves and deletes nothing, and exits non-zero. */
    public function test_default_partition_conflict_changes_nothing(): void
    {
        $this->pgsql();
        $db = $this->owner();
        $month = self::monthStart(12);
        $this->assertNotContains('audit_logs_'.$month->format('Y_m'), AuditPartitions::partitions($db));
        $id = $this->insertAt($month->addDays(2));
        $this->assertSame('audit_logs_default', $this->partitionOf($id));
        $before = AuditPartitions::partitions($db);

        Log::spy();
        $this->artisan('audit:ensure-partitions', ['--months' => '12'])->assertFailed();
        Log::shouldHaveReceived('error')->with(EnsureAuditPartitions::CONFLICT_EVENT, ['months' => 12])->once();

        $this->assertSame($before, AuditPartitions::partitions($db), 'no partition created (not even the months without a conflict)');
        $this->assertSame('audit_logs_default', $this->partitionOf($id), 'the row stays where it was');
        $this->assertSame(1, $db->table('audit_logs')->where('id', $id)->count());
    }

    /** §3.3: deleting a tenant sets tenant_id NULL on every partition (the parent FK, ON DELETE SET NULL). */
    public function test_deleting_a_tenant_sets_null_on_every_partition(): void
    {
        $this->pgsql();
        $tenant = Tenant::query()->create(['name' => 'Doomed']);
        $ids = [
            $this->insertAt(CarbonImmutable::parse('2025-06-01', 'UTC'), (string) $tenant->id),
            $this->insertAt(self::monthStart(1)->addHour(), (string) $tenant->id),
            $this->insertAt(self::monthStart(40), (string) $tenant->id),
        ];
        $this->assertSame(['audit_logs_legacy', 'audit_logs_'.self::monthStart(1)->format('Y_m'), 'audit_logs_default'], array_map(fn ($id) => $this->partitionOf($id), $ids));

        $platform = $this->rlsActive() ? DB::connection((string) config('tenancy.admin_connection')) : DB::connection();
        $platform->table('tenants')->where('id', $tenant->id)->delete();

        $this->assertSame([null, null, null], $this->owner()->table('audit_logs')->whereIn('id', $ids)->orderBy('created_at')->pluck('tenant_id')->all());
    }

    /** §3.3: backups:verify-restore checks partition RLS and privileges too. */
    public function test_restore_verifier_checks_partitions(): void
    {
        $this->requireRls();
        $owner = $this->owner();
        $check = fn () => collect((new RestoreVerifier($owner))->run())->keyBy('key')->get('rls_enabled');
        $this->assertTrue($check()['passed'], (string) $check()['detail']);

        $partition = 'audit_logs_'.self::monthStart(1)->format('Y_m');
        $owner->statement("GRANT SELECT ON {$partition} TO storeplix_app");
        try {
            $this->assertSame(['key' => 'rls_enabled', 'passed' => false, 'detail' => "1 partition open to direct access ({$partition})"], $check());
        } finally {
            $owner->select('select audit_logs_secure_partition(?::regclass)', [$partition]);
        }
        $owner->statement('ALTER TABLE audit_logs_legacy NO FORCE ROW LEVEL SECURITY');
        try {
            $this->assertFalse($check()['passed']);
            $this->artisan('tenancy:rls-enable')->assertSuccessful(); // re-applies P9C-5 to every partition
            $this->assertTrue($check()['passed'], (string) $check()['detail']);
        } finally {
            $owner->select("select audit_logs_secure_partition('audit_logs_legacy'::regclass)");
        }
    }

    /**
     * §3.1 on real rows: down() puts the plain table back with every row, up() attaches the existing rows (not copied),
     * keeps them all and routes new rows by month. Leaves the schema partitioned as before.
     */
    public function test_migration_keeps_existing_rows_and_is_reversible(): void
    {
        $this->pgsql();
        $db = $this->owner();
        $migration = require database_path('migrations/2026_12_18_000100_partition_audit_logs.php');
        $run = function (string $method) use ($db, $migration): void {
            $default = DB::getDefaultConnection();
            DB::setDefaultConnection((string) $db->getName());
            try {
                $db->transaction(fn () => $migration->{$method}());
            } finally {
                DB::setDefaultConnection($default);
            }
        };

        // PHASE-9D: the 9d-B chain migration sits on top (guard trigger, chain columns): roll it back first, re-apply after.
        $chain = require database_path('migrations/2026_12_20_000200_add_hash_chain_to_audit_logs.php');
        $runChain = function (string $method) use ($db, $chain): void {
            $default = DB::getDefaultConnection();
            DB::setDefaultConnection((string) $db->getName());
            try {
                $db->transaction(fn () => $chain->{$method}());
            } finally {
                DB::setDefaultConnection($default);
            }
        };
        $runChain('down');

        $newer = $this->insertAt(self::monthStart(1)->addDays(2)); // in a monthly partition: copied back by down()
        $run('down');
        try {
            $this->assertSame('r', $db->selectOne("select relkind from pg_class where oid = 'audit_logs'::regclass")->relkind);
            $this->assertSame(1, $db->table('audit_logs')->where('id', $newer)->count(), 'down() keeps rows of every partition');
            // Test data only: keep B (the first boundary after now and the newest row) as on a fresh database.
            $db->table('audit_logs')->where('id', $newer)->delete();
            $this->assertSame('PRIMARY KEY (id)', $db->selectOne("select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'audit_logs_pkey'")->d);
            $this->assertSame(2, (int) $db->selectOne("select count(*) as n from pg_policies where tablename = 'audit_logs'")->n);
            $old = [];
            foreach (range(1, 200) as $i) {
                $old[] = $this->insertAt(CarbonImmutable::parse('2024-01-01', 'UTC')->addHours($i * 37));
            }
            $relfilenode = (int) $db->selectOne("select relfilenode from pg_class where oid = 'audit_logs'::regclass")->relfilenode;
        } finally {
            $run('up');
            $runChain('up');
        }

        $this->assertTrue(AuditPartitions::isPartitioned($db));
        $this->assertSame($relfilenode, (int) $db->selectOne("select relfilenode from pg_class where oid = 'audit_logs_legacy'::regclass")->relfilenode, 'attached, not copied');
        $this->assertSame(200, $db->table('audit_logs')->whereIn('id', $old)->count());
        $this->assertSame(['audit_logs_legacy'], collect($old)->map(fn ($id) => $this->partitionOf($id))->unique()->values()->all());
        $routed = $this->insertAt(self::monthStart(1)->addDays(2));
        $this->assertSame('audit_logs_'.self::monthStart(1)->format('Y_m'), $this->partitionOf($routed));
    }
}
