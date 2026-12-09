<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Security\AuditChain\AuditChainRunner;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\AuditChain\AuditSealer;
use App\Domain\Security\AuditChain\AuditVerifications;
use App\Domain\Shared\Http\ApiException;
use App\Domain\Tenancy\Database\AuditPartitions;
use App\Domain\Tenancy\Database\RlsTables;
use App\Domain\Tenancy\Models\AuditLog;
use App\Domain\Tenancy\Models\Tenant;
use App\Domain\Tenancy\Support\AuditLogger;
use App\Domain\Tenancy\Support\PlatformDb;
use Carbon\CarbonImmutable;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\ForksRaces;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9D §4.2 – §4.4 on Postgres (S399 – S401, AC 5): canonical v1 in SQL equals the golden vectors (= PHP), the definer
 * sealer (bounds, privileges, cutover, partitions), the guard trigger (SP902 on every partition, owner fill-in and FK SET
 * NULL allowed), the privilege matrix INFRA's api-rls job checks, and the sealing races.
 */
#[Group('auditchain')]
#[Group('rls')]
#[Group('security')]
class AuditChainPostgresTest extends TestCase
{
    use ForksRaces, RefreshDatabase, RlsFixtures;

    private const SECURITY_TABLES = ['audit_chain_settings', 'audit_chain_heads', 'audit_chain_checkpoints', 'audit_chain_anchors',
        'audit_chain_verifications', 'dependency_audit_runs', 'dependency_advisories', 'security_findings', 'security_finding_events'];

    protected function setUp(): void
    {
        parent::setUp();
        if (DB::connection()->getDriverName() !== 'pgsql') {
            $this->markTestSkipped('The SQL sealer, guard trigger and grants exist on Postgres only.');
        }
        AuditChainStatus::forgetFacts();
    }

    /** Writes an audit row as the platform jobs do (RLS mode: pgsql_admin, so platform and any tenant row are allowed). */
    private function audit(string $action, mixed $subject = null, array $meta = [], string|false $tenantId = false): AuditLog
    {
        return app(AuditLogger::class)->log($action, $subject, $meta, tenantId: $tenantId, system: true, connection: PlatformDb::connectionName());
    }

    private function owner(): ConnectionInterface
    {
        return $this->rlsActive() ? DB::connection((string) config('tenancy.owner_connection')) : DB::connection();
    }

    private function needsRls(): void
    {
        if (! $this->rlsActive()) {
            $this->markTestSkipped('Role / privilege checks need the api-rls setup (owner, app and admin roles).');
        }
    }

    private function insertAt(CarbonImmutable $at, ?string $tenantId = null): string
    {
        $id = strtolower((string) Str::ulid());
        $this->owner()->table('audit_logs')->insert(['id' => $id, 'tenant_id' => $tenantId, 'actor_type' => 'system', 'action' => 'test.pg',
            'created_at' => $at->utc()->format('Y-m-d H:i:s')]);

        return $id;
    }

    public function test_sql_canonical_form_matches_the_golden_vectors(): void
    {
        $fixture = json_decode((string) file_get_contents(base_path('tests/Fixtures/audit-chain-v1.json')), true);
        foreach ($fixture['vectors'] as $v) {
            $sql = $this->owner()->selectOne('select public.audit_logs_hash_v1(?::smallint, ?, ?::bigint, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamp) as h', [
                $v['hash_version'], $v['chain_key'], $v['chain_seq'], $v['prev_hash'], $v['id'], $v['actor_type'], $v['actor_id'], $v['action'],
                $v['subject_type'], $v['subject_id'], $v['ip'], $v['user_agent'], $v['request_id'], $v['meta'], $v['created_at'],
            ])->h;
            $this->assertSame($v['expected_hash'], $sql, $v['name']);
        }
    }

    public function test_sealer_covers_every_partition_and_skips_legacy_rows(): void
    {
        $tenant = Tenant::query()->create(['name' => 'Partitions']);
        $legacy = $this->insertAt(CarbonImmutable::parse('2024-03-01', 'UTC'), (string) $tenant->id);
        $now = $this->insertAt(CarbonImmutable::now('UTC')->addSecond(), (string) $tenant->id);
        $default = $this->insertAt(CarbonImmutable::now('UTC')->startOfMonth()->addMonthsNoOverflow(30), (string) $tenant->id); // default partition
        $this->audit('test.json', null, ['b' => 1, 'a' => ['x' => 'বাংলা']], tenantId: false);

        app(AuditSealer::class)->run();
        $rows = $this->owner()->table('audit_logs')->whereIn('id', [$legacy, $now, $default])->get()->keyBy('id');
        $this->assertNull($rows[$legacy]->row_hash);
        $this->assertNotNull($rows[$now]->row_hash);
        $this->assertNotNull($rows[$default]->row_hash);
        $this->assertSame('audit_logs_default', $this->owner()->selectOne('select tableoid::regclass::text as p from audit_logs where id = ?', [$default])->p);
        $this->assertSame((int) $rows[$now]->chain_seq + 1, (int) $rows[$default]->chain_seq, 'ordered by created_at');
        $this->assertSame(0, (int) $this->owner()->table('audit_logs')->whereNull('row_hash')->where('created_at', '>=', AuditChainStatus::cutoverText())->count());

        // The PHP verifier agrees with every SQL-sealed row (json meta read as text, as stored).
        $this->assertSame('passed', app(AuditChainRunner::class)->run(AuditVerifications::queue('full', null, 'schedule', null))->status);
    }

    public function test_seal_function_bounds_and_privileges(): void
    {
        $db = $this->owner();
        $fn = $db->selectOne("select p.prosecdef, p.proconfig::text as config, pg_get_userbyid(p.proowner) as owner,
                has_function_privilege('storeplix_app', p.oid, 'EXECUTE') as app, has_function_privilege('storeplix_admin', p.oid, 'EXECUTE') as admin,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public
              from pg_proc p where p.oid = 'audit_logs_seal(integer)'::regprocedure");
        $this->assertTrue((bool) $fn->prosecdef);
        $this->assertStringContainsString('search_path=pg_catalog, public, pg_temp', (string) $fn->config);
        $this->assertFalse((bool) $fn->public);
        $admin = PlatformDb::connection();
        foreach ([0, 5001, -1] as $bad) {
            $this->assertSame('22023', $this->sqlState(fn () => $admin->transaction(fn () => $admin->select('select public.audit_logs_seal(?)', [$bad]))), "limit={$bad}");
        }
        if ($this->rlsActive()) {
            $this->assertSame('storeplix_owner', $fn->owner);
            $this->assertFalse((bool) $fn->app);
            $this->assertTrue((bool) $fn->admin);
            $this->assertSame('42501', $this->sqlState(fn () => DB::select('select public.audit_logs_seal(10)')));
        }
    }

    /** The checks INFRA's api-rls job runs (coordinator §6), asserted here too. */
    public function test_privilege_matrix(): void
    {
        $this->needsRls();
        $db = $this->owner();
        foreach (['UPDATE', 'DELETE', 'TRUNCATE'] as $p) {
            $this->assertFalse((bool) $db->selectOne("select has_table_privilege('storeplix_admin', 'public.audit_logs', ?) as x", [$p])->x, "admin {$p}");
        }
        $this->assertFalse((bool) $db->selectOne("select has_any_column_privilege('storeplix_admin', 'public.audit_logs', 'UPDATE') as x")->x, 'admin column UPDATE');
        $app = collect($db->select("select privilege_type from information_schema.role_table_grants where grantee = 'storeplix_app' and table_schema = 'public' and table_name = 'audit_logs'"))
            ->pluck('privilege_type')->sort()->values()->all();
        $this->assertSame(['INSERT', 'SELECT'], $app);
        foreach (self::SECURITY_TABLES as $table) {
            $this->assertContains($table, RlsTables::PLATFORM, $table);
            $this->assertFalse((bool) $db->selectOne("select has_table_privilege('storeplix_app', ?, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as x", ["public.{$table}"])->x, $table);
            $this->assertFalse((bool) $db->selectOne("select has_any_column_privilege('storeplix_app', ?, 'SELECT,INSERT,UPDATE,REFERENCES') as x", ["public.{$table}"])->x, $table);
        }
        $this->assertFalse((bool) $db->selectOne("select has_table_privilege('storeplix_admin', 'public.security_finding_events', 'UPDATE') as x")->x);
        $this->assertFalse((bool) $db->selectOne("select has_table_privilege('storeplix_admin', 'public.audit_chain_heads', 'UPDATE') as x")->x, 'heads move only through the definer');
    }

    public function test_guard_trigger_blocks_rewrites_on_every_partition(): void
    {
        $db = $this->owner();
        foreach (['audit_logs', ...AuditPartitions::partitions($db)] as $rel) {
            $t = $db->selectOne("select t.tgenabled, t.tgtype from pg_trigger t where t.tgrelid = ?::regclass and t.tgname = 'audit_logs_guard'", [$rel]);
            $this->assertNotNull($t, $rel);
            $this->assertSame('O', $t->tgenabled, $rel);
            // ROW (1) | BEFORE (2) | DELETE (8) | UPDATE (16)
            $this->assertSame(1 | 2 | 8 | 16, (int) $t->tgtype & (1 | 2 | 4 | 8 | 16 | 32), $rel);
        }

        $tenant = Tenant::query()->create(['name' => 'Guarded']);
        $sealed = (string) $this->audit('test.guard', null, ['k' => 'v'], tenantId: (string) $tenant->id)->id;
        $legacy = $this->insertAt(CarbonImmutable::parse('2024-03-01', 'UTC'));
        app(AuditSealer::class)->run();

        // Even the owner (who may fill NULL chain columns) cannot change a sealed row, a legacy row, or delete either.
        $columns = ['action' => 'x', 'meta' => '{"k":"w"}', 'ip' => '1.1.1.1', 'actor_id' => 'y', 'request_id' => 'r', 'row_hash' => str_repeat('a', 64),
            'chain_seq' => 99, 'created_at' => '2031-01-01 00:00:00'];
        foreach ($columns as $column => $value) {
            $this->assertSame('SP902', $this->sqlState(fn () => $db->transaction(fn () => $db->table('audit_logs')->where('id', $sealed)->update([$column => $value]))), $column);
        }
        $this->assertSame('SP902', $this->sqlState(fn () => $db->transaction(fn () => $db->table('audit_logs')->where('id', $legacy)->update(['action' => 'x']))));
        $this->assertSame('SP902', $this->sqlState(fn () => $db->transaction(fn () => $db->table('audit_logs')->where('id', $legacy)->update(['row_hash' => str_repeat('a', 64)]))), 'legacy rows are never chained');
        foreach ([$sealed, $legacy] as $id) {
            $this->assertSame('SP902', $this->sqlState(fn () => $db->transaction(fn () => $db->table('audit_logs')->where('id', $id)->delete())));
        }
        if ($this->rlsActive()) {
            $admin = PlatformDb::connection();
            $this->assertSame('42501', $this->sqlState(fn () => $admin->transaction(fn () => $admin->table('audit_logs')->where('id', $sealed)->delete())));
            $this->assertSame('42501', $this->sqlState(fn () => $admin->transaction(fn () => $admin->statement('TRUNCATE audit_logs'))));
        }

        // FK ON DELETE SET NULL is the one allowed change, and the hash stays valid (tenant_id is not hashed).
        PlatformDb::connection()->table('tenants')->where('id', $tenant->id)->delete();
        $this->assertNull($db->table('audit_logs')->where('id', $sealed)->value('tenant_id'));
        $this->assertSame('passed', app(AuditChainRunner::class)->run(AuditVerifications::queue('full', null, 'schedule', null))->status);

        // A partition created later inherits the trigger.
        AuditPartitions::ensure(PlatformDb::connection(), 6);
        $newest = collect(AuditPartitions::partitions($db))->filter(fn ($p) => preg_match('/_\d{4}_\d{2}$/', $p) === 1)->sort()->last();
        $this->assertTrue((bool) $db->selectOne("select exists (select 1 from pg_trigger where tgrelid = ?::regclass and tgname = 'audit_logs_guard') as x", [$newest])->x);
    }

    /** AC 5: two sealers at once never fork a chain; rows inserted during sealing are sealed later, in order. */
    #[Group('race')]
    public function test_concurrent_sealers_and_inserts_keep_one_gapless_chain(): void
    {
        $this->requirePostgresRace();
        try {
            $tenant = Tenant::query()->create(['name' => 'Race']);
            for ($i = 0; $i < 60; $i++) {
                $this->audit('test.race', null, ['i' => $i], tenantId: $i % 2 === 0 ? (string) $tenant->id : false);
            }
            $results = $this->parallel(4, function (int $i) use ($tenant): int {
                if ($i === 3) {
                    for ($j = 0; $j < 20; $j++) {
                        $this->audit('test.race.late', null, ['j' => $j], tenantId: (string) $tenant->id);
                    }

                    return 201;
                }
                for ($k = 0; $k < 10; $k++) {
                    app(AuditSealer::class)->sealBatch(7);
                }

                return 200;
            });
            $this->assertSame([200, 200, 200, 201], $results);
            app(AuditSealer::class)->run();

            $db = $this->owner();
            foreach ($db->table('audit_chain_heads')->get() as $head) {
                $seqs = $db->table('audit_logs')->where('chain_key', $head->chain_key)->orderBy('chain_seq')->pluck('chain_seq')->map(fn ($s) => (int) $s)->all();
                $this->assertSame(range(1, (int) $head->seq), $seqs, "chain {$head->chain_key}: one row per seq, no gap, no fork");
            }
            $this->assertSame(0, (int) $db->table('audit_logs')->whereNull('row_hash')->where('created_at', '>=', AuditChainStatus::cutoverText())->count());
            $run = app(AuditChainRunner::class)->run(AuditVerifications::queue('full', null, 'schedule', null));
            $this->assertSame('passed', $run->status, json_encode($run->breaks));
        } finally {
            $this->raceCleanup();
            $this->reseedCutover();
        }
    }

    /** AC 5: two staff starting a run at once → exactly one is queued (single flight). */
    #[Group('race')]
    public function test_concurrent_starts_queue_one_verification(): void
    {
        $this->requirePostgresRace();
        try {
            $results = $this->parallel(4, function (): int {
                try {
                    AuditVerifications::queue('full', null, 'schedule', null);

                    return 202;
                } catch (ApiException $e) {
                    return $e->getStatusCode();
                }
            });
            sort($results);
            $this->assertSame([202, 409, 409, 409], $results);
            $this->assertSame(1, PlatformDb::connection()->table('audit_chain_verifications')->count());
        } finally {
            $this->raceCleanup();
            $this->reseedCutover();
        }
    }

    /** raceCleanup() keeps audit_chain_settings; make sure the row exists for the next test either way. */
    private function reseedCutover(): void
    {
        $db = $this->owner();
        if (! $db->table('audit_chain_settings')->where('id', 1)->exists()) {
            $db->table('audit_chain_settings')->insert(['id' => 1, 'cutover_at' => now()->utc()->startOfSecond(), 'updated_at' => now()]);
        }
    }
}
