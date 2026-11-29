<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Backups\Restore\RestoreVerifier;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9B §8.2 (P9B-15): the `backups:verify-restore` checks against a Postgres fixture (the test database stands in
 * for the restored copy; the command itself refuses the default connection — BackupsCommandsTest). Each check passes
 * on a seeded database; RLS data needs the api-rls setup. Forced failures as the superuser: RestoreVerifierSuperuserTest.
 */
#[Group('backups')]
class RestoreVerifierTest extends TestCase
{
    use RefreshDatabase, RlsFixtures;

    protected function setUp(): void
    {
        parent::setUp();
        if (DB::connection()->getDriverName() !== 'pgsql') {
            $this->markTestSkipped('Needs Postgres (restore drill checks read pg catalogs).');
        }
    }

    private function verifier(?CarbonImmutable $target = null, bool $admin = false): RestoreVerifier
    {
        // With RLS on, the default connection is the app role; the drill runs as the owner of the scratch copy.
        $db = $this->rlsActive() ? DB::connection((string) config('tenancy.owner_connection')) : DB::connection();

        return new RestoreVerifier($db, $target);
    }

    /** @return array<string, array{key: string, passed: bool, detail: string|null}> */
    private function checks(?CarbonImmutable $target = null): array
    {
        return collect($this->verifier($target)->run())->keyBy('key')->all();
    }

    public function test_catalog_checks_pass_and_fail_when_forced(): void
    {
        $c = $this->checks();
        $this->assertTrue($c['migrations_current']['passed'], (string) $c['migrations_current']['detail']);
        $this->assertTrue($c['foreign_keys_valid']['passed'], (string) $c['foreign_keys_valid']['detail']);
        $this->assertTrue($c['sequences_ahead']['passed'], (string) $c['sequences_ahead']['detail']);
        $this->assertTrue($c['extensions_present']['passed'], (string) $c['extensions_present']['detail']);
        $this->assertArrayNotHasKey('latest_row_before_target', $c, 'omitted without a target');

        $this->assertFalse($c['row_counts_sane']['passed'], 'empty tables');
        $this->assertSame('tenants is empty', $c['row_counts_sane']['detail']);

        config(['backups.extensions' => ['pg_trgm', 'not_a_real_extension']]);
        $this->assertSame('Missing: not_a_real_extension', $this->checks()['extensions_present']['detail']);

        $owner = $this->rlsActive() ? DB::connection((string) config('tenancy.owner_connection')) : DB::connection();
        $owner->table('migrations')->insert(['migration' => '2099_01_01_000000_from_the_future', 'batch' => 999]);
        try {
            $this->assertSame('1 unknown migration', $this->checks()['migrations_current']['detail']);
        } finally {
            $owner->table('migrations')->where('migration', '2099_01_01_000000_from_the_future')->delete();
        }
    }

    /** A role problem is a failure, never a pass: without the role the isolation check proved nothing. */
    public function test_isolation_fails_when_the_restore_user_cannot_act_as_the_app_role(): void
    {
        $this->requireRls();
        $this->twoTenantsWithOrders();
        $this->assertFalse((bool) DB::connection((string) config('tenancy.owner_connection'))
            ->selectOne("select pg_has_role(current_user, 'storeplix_app', 'MEMBER') as m")->m);
        $check = $this->checks(CarbonImmutable::now()->addMinute())['tenant_reads_isolated'];
        $this->assertSame(['key' => 'tenant_reads_isolated', 'passed' => false, 'detail' => 'Restore user cannot act as the app role'], $check);
    }

    public function test_row_counts_target_and_media_with_data(): void
    {
        $this->requireRls();
        $shops = $this->twoTenantsWithOrders();
        $c = $this->checks(CarbonImmutable::now()->addMinute());
        foreach (['row_counts_sane', 'latest_row_before_target', 'rls_enabled', 'roles_present'] as $key) {
            $this->assertTrue($c[$key]['passed'], $key.': '.$c[$key]['detail']);
        }
        $late = $this->checks(CarbonImmutable::now()->subHour())['latest_row_before_target'];
        $this->assertFalse($late['passed']);
        $this->assertStringStartsWith('Newest order', (string) $late['detail']);
        unset($shops);
    }
}
