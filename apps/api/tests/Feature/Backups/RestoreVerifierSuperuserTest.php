<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Backups\Restore\RestoreVerifier;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9B §8.2: forced failures of the `backups:verify-restore` checks as a superuser, like the drill's restore user.
 * Not in the `backups` group: api-rls fails on a skip and has no superuser login. The `security` step of api-postgres
 * runs it.
 */
#[Group('backups-superuser')]
#[Group('security')]
class RestoreVerifierSuperuserTest extends TestCase
{
    use RefreshDatabase, RlsFixtures;

    /** @return array<string, array{key: string, passed: bool, detail: string|null}> */
    private function checks(CarbonImmutable $target): array
    {
        return collect((new RestoreVerifier(DB::connection(), $target))->run())->keyBy('key')->all();
    }

    /**
     * Every other forced failure, as the superuser the drill uses: the DDL happens inside the test transaction, so this
     * needs the plain Postgres job (api-postgres), where the default connection is a superuser.
     */
    public function test_each_restore_problem_fails_its_check(): void
    {
        if ($this->rlsActive() || DB::connection()->getDriverName() !== 'pgsql') {
            $this->markTestSkipped('Runs as the superuser (plain Postgres job).');
        }
        $shops = $this->twoTenantsWithOrders();
        $this->assertTrue((bool) DB::selectOne('select rolsuper from pg_roles where rolname = current_user')->rolsuper);
        $now = CarbonImmutable::now()->addMinute();
        $good = $this->checks($now);
        foreach (['rls_enabled', 'roles_present', 'row_counts_sane', 'latest_row_before_target', 'tenant_reads_isolated', 'foreign_keys_valid', 'sequences_ahead'] as $key) {
            $this->assertTrue($good[$key]['passed'], $key.': '.$good[$key]['detail']);
        }
        $this->assertSame('orders, customers isolated', $good['tenant_reads_isolated']['detail'], 'the check really ran');
        $this->assertSame('f', $this->flag('select current_user <> session_user'), 'the role is reset');

        // break it → [passed, detail] of one check → rolled back
        $broken = function (string $key, array $sql) use ($now): array {
            DB::beginTransaction();
            try {
                foreach ($sql as $statement) {
                    DB::statement($statement);
                }
                $c = $this->checks($now)[$key];

                return [$c['passed'], $c['detail']];
            } finally {
                DB::rollBack();
            }
        };
        $this->assertSame([false, '1 table without forced RLS (orders)'], $broken('rls_enabled', ['alter table orders no force row level security']));
        $this->assertSame([false, '1 table without forced RLS (customers)'], $broken('rls_enabled', ['alter table customers disable row level security']));
        $this->assertSame([false, 'App role may change audit_logs'], $broken('rls_enabled', ['grant update on audit_logs to storeplix_app']));
        $this->assertSame([false, 'App role bypasses RLS'], $broken('roles_present', ['alter role storeplix_app bypassrls']));
        $this->assertSame([false, 'Missing: storeplix_admin'], $broken('roles_present', ['alter role storeplix_admin rename to storeplix_admin_gone']));
        $this->assertSame([false, 'App role missing'], $broken('tenant_reads_isolated', ['alter role storeplix_app rename to storeplix_app_gone']));
        $this->assertSame([false, 'orders: 1 rows of another tenant visible'], $broken('tenant_reads_isolated', ['create policy leak on orders for select to storeplix_app using (true)']));
        $this->assertFalse($broken('tenant_reads_isolated', ['create policy leak on customers for select to storeplix_app using (true)'])[0]);
        $this->assertStringContainsString('visible without a tenant', (string) $broken('tenant_reads_isolated', [
            "create policy leak on orders for select to storeplix_app using (current_setting('app.tenant_id', true) = '')"])[1]);
        $this->assertFalse($broken('tenant_reads_isolated', ['alter role storeplix_app bypassrls'])[0]);
        $this->assertSame([false, '1 foreign key not validated'], $broken('foreign_keys_valid', ['create table zz_parent (id int primary key)',
            'create table zz_child (p int)', 'alter table zz_child add constraint zz_fk foreign key (p) references zz_parent (id) not valid']));
        $this->assertSame([false, 'Behind: zz_seq_id_seq'], $broken('sequences_ahead', ['create table zz_seq (id bigserial primary key)', 'insert into zz_seq values (500)']));
        $this->assertStringContainsString('restore_drill_number_seq', (string) $broken('sequences_ahead', [
            "insert into restore_drills (id, run_id, number, started_at, finished_at, target_time, result, total_seconds, rto_seconds, within_rto, checks, checks_passed, checks_total, created_at)
             values ('01jcbackupsseqbehind000000', 'seq:behind', 999999999, now(), now(), now(), 'failed', 1, 3600, true, '[]', 0, 0, now())", ])[1]);

        // media: the newest rows must exist on the media disk
        Storage::fake('public');
        config(['storeplix.media_disk' => 'public']);
        DB::table('media')->delete();
        DB::table('media')->insert(['id' => strtolower((string) Str::ulid()), 'tenant_id' => $shops['a']['tenant']->id, 'purpose' => 'product', 'disk' => 'public',
            'path' => 'tenants/restore-check/a.webp', 'mime' => 'image/webp', 'size_bytes' => 1, 'width' => 1, 'height' => 1, 'checksum' => str_repeat('a', 64),
            'status' => 'ready', 'created_at' => now(), 'updated_at' => now()]);
        $paths = DB::table('media')->pluck('path');
        $this->assertFalse($this->checks($now)['media_references_resolve']['passed']);
        $this->assertStringContainsString('files missing', (string) $this->checks($now)['media_references_resolve']['detail']);
        foreach ($paths as $path) {
            Storage::disk('public')->put((string) $path, 'x');
        }
        $this->assertTrue($this->checks($now)['media_references_resolve']['passed']);
    }

    private function flag(string $sql): string
    {
        return current((array) DB::selectOne($sql)) ? 't' : 'f';
    }
}
