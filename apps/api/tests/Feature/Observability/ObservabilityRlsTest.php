<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Tenancy\Database\RlsPolicies;
use App\Domain\Tenancy\Database\RlsTables;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9A §11, S363 (pattern of PlatformSmsRlsTest): the four tables are platform tables (RlsTables::PLATFORM, no
 * tenant_id); on Postgres with RLS the app role has no privilege on incidents / incident_updates / health_samples and
 * only SELECT, INSERT, UPDATE on health_probes; readiness still works as the app role.
 */
#[Group('observability')]
#[Group('rls')]
#[Group('security')]
class ObservabilityRlsTest extends TestCase
{
    use RefreshDatabase, RlsFixtures;

    private const TABLES = ['incidents', 'incident_updates', 'health_samples', 'health_probes'];

    public function test_tables_are_platform_tables_without_tenant_id(): void
    {
        foreach (self::TABLES as $table) {
            $this->assertContains($table, RlsTables::PLATFORM);
            $this->assertNotContains($table, RlsTables::TENANT);
            $this->assertFalse(Schema::hasColumn($table, 'tenant_id'), $table);
        }
    }

    public function test_app_role_grants(): void
    {
        $this->requireRls();
        $role = RlsPolicies::APP_ROLE;
        $has = fn (string $table, string $privilege) => (bool) DB::selectOne('select has_table_privilege(?, ?, ?) as v', [$role, $table, $privilege])->v;
        foreach (['incidents', 'incident_updates', 'health_samples'] as $table) {
            foreach (['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as $privilege) {
                $this->assertFalse($has($table, $privilege), "{$table} {$privilege}");
            }
            $this->assertSame('42501', $this->sqlState(fn () => DB::select("select count(*) from {$table}")));
        }
        foreach (['SELECT', 'INSERT', 'UPDATE'] as $privilege) {
            $this->assertTrue($has('health_probes', $privilege), "health_probes {$privilege}");
        }
        $this->assertFalse($has('health_probes', 'DELETE'));
        $this->assertFalse($has('health_probes', 'TRUNCATE'));
        $this->getJson('/api/v1/health/ready')->assertOk();
    }
}
