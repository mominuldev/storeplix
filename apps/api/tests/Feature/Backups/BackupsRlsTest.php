<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Tenancy\Database\RlsPolicies;
use App\Domain\Tenancy\Database\RlsTables;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9B §12.3, S371: the three backup tables are platform tables (no tenant_id); on Postgres with RLS the app role
 * may only SELECT and INSERT them (rows are immutable) and use `restore_drill_number_seq`; the report endpoint still
 * works as the app role.
 */
#[Group('backups')]
#[Group('rls')]
#[Group('security')]
class BackupsRlsTest extends TestCase
{
    use RefreshDatabase, RlsFixtures;

    private const TABLES = ['backup_runs', 'restore_drills', 'backup_status_reports'];

    public function test_tables_are_platform_tables_without_tenant_id(): void
    {
        foreach (self::TABLES as $table) {
            $this->assertContains($table, RlsTables::PLATFORM);
            $this->assertNotContains($table, RlsTables::TENANT);
            $this->assertFalse(Schema::hasColumn($table, 'tenant_id'), $table);
        }
    }

    public function test_app_role_may_only_select_and_insert(): void
    {
        $this->requireRls();
        $role = RlsPolicies::APP_ROLE;
        $has = fn (string $table, string $privilege) => (bool) DB::selectOne('select has_table_privilege(?, ?, ?) as v', [$role, $table, $privilege])->v;
        foreach (self::TABLES as $table) {
            $this->assertTrue($has($table, 'SELECT'), "{$table} SELECT");
            $this->assertTrue($has($table, 'INSERT'), "{$table} INSERT");
            foreach (['UPDATE', 'DELETE', 'TRUNCATE'] as $privilege) {
                $this->assertFalse($has($table, $privilege), "{$table} {$privilege}");
            }
        }
        $this->assertTrue((bool) DB::selectOne("select has_sequence_privilege(?, 'restore_drill_number_seq', 'USAGE') as v", [$role])->v);

        config(['backups.report_token' => str_repeat('t', 40)]);
        $now = CarbonImmutable::now();
        $this->withHeaders(['Authorization' => 'Bearer '.str_repeat('t', 40), 'Referer' => 'http://db-1.internal/'])
            ->postJson('/api/v1/internal/backups/runs', ['run_id' => 'db-1:rls-check-1', 'kind' => 'archive_check', 'status' => 'succeeded',
                'started_at' => $now->subMinute()->toIso8601ZuluString(), 'finished_at' => $now->toIso8601ZuluString()])->assertCreated();
        $this->assertSame('42501', $this->sqlState(fn () => DB::table('backup_runs')->update(['status' => 'failed'])));
        $this->assertSame('42501', $this->sqlState(fn () => DB::table('backup_runs')->delete()));
    }
}
