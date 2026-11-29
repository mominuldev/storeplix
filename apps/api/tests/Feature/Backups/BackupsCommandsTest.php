<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Backups\BackupFakeFlag;
use App\Domain\Backups\BackupHealth;
use App\Domain\Backups\BackupsServiceProvider;
use App\Domain\Backups\Console\RecordTenantRecoveryCommand;
use App\Domain\Backups\Models\BackupRun;
use App\Domain\Backups\Models\BackupStatusReport;
use App\Domain\Backups\Models\RestoreDrill;
use App\Domain\Backups\Restore\RestoreConnection;
use App\Domain\Observability\Incidents\IncidentService;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\Incidents\Models\IncidentUpdate;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Tenancy\Models\AuditLog;
use App\Domain\Tenancy\Models\Tenant;
use Illuminate\Console\Scheduling\Schedule;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Tests\Support\BackupFixtures;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9B §8.3, §8.4, P9B-23, S365, S374 – S376: `backups:fake` scenarios (refused in production), the boot
 * refusals, `backups:prune`, the restore-connection refusal of `verify-restore` / `export-tenant-rows`, the tenant row
 * export (one tenant only, FK order, manifest) and `record-tenant-recovery` (audit row + incident note, operator rules).
 */
#[Group('backups')]
#[Group('security')]
class BackupsCommandsTest extends TestCase
{
    use BackupFixtures, ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    private ?string $scratch = null;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        $this->monitorBackups();
    }

    protected function tearDown(): void
    {
        BackupFakeFlag::clear();
        if ($this->scratch !== null) {
            DB::purge('pgsql_restore');
            @unlink($this->scratch);
            File::deleteDirectory($this->out());
        }
        parent::tearDown();
    }

    private function out(): string
    {
        return sys_get_temp_dir().'/storeplix-export-test-'.getmypid();
    }

    /** @return array{0: string, 1: list<string>} */
    private function evaluate(): array
    {
        return BackupHealth::evaluate(app(BackupHealth::class)->facts());
    }

    public function test_fake_scenarios(): void
    {
        $this->artisan('backups:fake', ['--scenario' => 'healthy'])->assertSuccessful();
        $this->assertSame(['operational', []], $this->evaluate());
        $this->assertSame(3, RestoreDrill::query()->count());
        $this->assertSame(1, RestoreDrill::query()->where('result', 'failed')->count());
        $this->assertGreaterThanOrEqual(35, BackupRun::query()->whereIn('kind', ['full', 'differential'])->count());
        $this->assertSame(96, BackupStatusReport::query()->count());
        $this->assertSame('operational', $this->obsState()->current()['backups']['status'] ?? null, 'the live state is refreshed');

        $this->artisan('backups:fake', ['--scenario' => 'degraded'])->assertSuccessful();
        $this->assertSame(['degraded', ['Last backup failed', 'Restore drill overdue (41 days)', 'Last restore drill failed']], $this->evaluate());
        $this->assertSame(3, RestoreDrill::query()->count(), 'rows are replaced, not added');
        $this->assertTrue(ObservabilityDb::query(Incident::class)->where('alert_rule', 'restore_drill_overdue')->where('alert_component', 'backups')->exists());

        $this->artisan('backups:fake', ['--scenario' => 'down'])->assertSuccessful();
        [$status, $reasons] = $this->evaluate();
        $this->assertSame('down', $status);
        $this->assertSame(['Last backup 31 h ago', 'WAL archiving failing · 37 failures in 24 h'], $reasons);

        $archived = now()->startOfMinute()->subMinutes(47);
        $newest = BackupStatusReport::query()->orderByDesc('reported_at')->first();
        $this->assertLessThanOrEqual(60, abs($newest->latest_recovery_at->diffInSeconds($archived)), 'no restore point after the last archived WAL');
        $this->assertFakeSnapshotsAreConsistent();

        $this->artisan('backups:fake', ['--scenario' => 'never'])->assertSuccessful();
        $this->assertSame(['unknown', ['No backup report yet']], $this->evaluate());
        $this->assertFalse(BackupFakeFlag::exists());

        $this->artisan('backups:fake', ['--scenario' => 'healthy'])->assertSuccessful();
        $this->assertTrue(BackupFakeFlag::exists());
        $this->assertFakeSnapshotsAreConsistent();
        foreach (RestoreDrill::query()->where('result', 'passed')->get() as $drill) {
            $this->assertSame([], array_diff(RestoreDrill::MANDATORY_CHECKS, array_column($drill->checks, 'key')), 'passed drills are complete');
        }
        $this->artisan('backups:fake', ['--clear' => true])->assertSuccessful();
        $this->assertSame(0, BackupRun::query()->count() + RestoreDrill::query()->count() + BackupStatusReport::query()->count());
        $this->assertFalse(BackupFakeFlag::exists());
        $this->artisan('backups:fake', ['--scenario' => 'chaos'])->assertFailed();
    }

    private function assertFakeSnapshotsAreConsistent(): void
    {
        foreach (BackupStatusReport::query()->get() as $s) {
            $this->assertLessThanOrEqual(strtotime((string) $s->archiver['last_archived_at']), $s->latest_recovery_at->getTimestamp(), 'E5');
            $this->assertLessThanOrEqual($s->reported_at->getTimestamp(), strtotime((string) $s->archiver['last_archived_at']));
            $this->assertLessThanOrEqual($s->latest_recovery_at->getTimestamp(), $s->earliest_recovery_at->getTimestamp());
        }
    }

    public function test_fake_refused_in_production_and_boot_refusals(): void
    {
        $this->app['env'] = 'production';
        $this->artisan('backups:fake', ['--scenario' => 'healthy'])->assertFailed();
        $this->assertSame(0, BackupRun::query()->count());
        $this->assertThrows(fn () => BackupFakeFlag::write('healthy', []), RuntimeException::class);

        File::put(BackupFakeFlag::path(), '{}');
        $this->assertThrows(fn () => BackupsServiceProvider::assertSafeConfiguration($this->app), RuntimeException::class, 'backups:fake');
        File::delete(BackupFakeFlag::path());

        config(['backups.report_token' => 'too-short']);
        $this->assertThrows(fn () => BackupsServiceProvider::assertSafeConfiguration($this->app), RuntimeException::class, 'BACKUP_REPORT_TOKEN');
        config(['backups.report_token' => str_repeat('k', 32)]);
        BackupsServiceProvider::assertSafeConfiguration($this->app);
        config(['backups.report_token' => '']);
        BackupsServiceProvider::assertSafeConfiguration($this->app);

        $this->app['env'] = 'testing';
        config(['backups.report_token' => 'short']);
        BackupsServiceProvider::assertSafeConfiguration($this->app);
        $this->assertTrue(true);
    }

    public function test_prune_keeps_backups_and_drills(): void
    {
        $this->addRun('archive_check', 'succeeded', 91 * 86400, null, null);
        $this->addRun('archive_check', 'succeeded', 89 * 86400, null, null);
        $this->addRun('full', 'succeeded', 120 * 86400);
        $this->addRun('expire', 'succeeded', 120 * 86400, null, -5);
        $this->addDrill('passed', 200);
        $this->addSnapshot(8 * 86400);
        $this->addSnapshot(6 * 86400);
        $this->artisan('backups:prune')->assertSuccessful();
        $this->assertSame(1, BackupRun::query()->where('kind', 'archive_check')->count());
        $this->assertSame(3, BackupRun::query()->count());
        $this->assertSame(1, RestoreDrill::query()->count());
        $this->assertSame(1, BackupStatusReport::query()->count());

        $events = collect(app(Schedule::class)->events())->filter(fn ($e) => str_contains((string) $e->command, 'backups:prune'));
        $this->assertCount(1, $events);
        $this->assertSame('5 4 * * *', $events->first()->expression);
        $this->assertSame('UTC', $events->first()->timezone);
    }

    public function test_restore_tools_refuse_the_default_connection(): void
    {
        $default = (string) config('database.default');
        $this->assertNotNull(RestoreConnection::refusal($default));
        config(['database.connections.copy_of_default' => config("database.connections.{$default}")]);
        $this->assertNotNull(RestoreConnection::refusal('copy_of_default'), 'same database under another name');
        config(['database.connections.pgsql_restore.host' => '', 'database.connections.pgsql_restore.database' => '']);
        $this->assertNotNull(RestoreConnection::refusal('pgsql_restore'), 'not configured');
        config(['database.connections.pgsql_restore.host' => '10.9.8.7', 'database.connections.pgsql_restore.database' => 'storeplix_drill']);
        $this->assertNull(RestoreConnection::refusal('pgsql_restore'));

        $this->assertNotNull(RestoreConnection::refusal('no_such_connection'));
        config(['database.connections.pgsql_restore.host' => ['10.9.8.7', '10.9.8.8']]);
        $this->assertStringContainsString('exactly one host', (string) RestoreConnection::refusal('pgsql_restore'));

        foreach ([$default, 'copy_of_default'] as $name) {
            $this->artisan('backups:verify-restore', ['--connection' => $name, '--json' => true])->assertFailed();
            $this->artisan('backups:export-tenant-rows', ['tenant' => strtolower((string) Str::ulid()), '--connection' => $name])->assertFailed();
        }
    }

    /** A3 / S6: configuration only (no server): host aliases and URLs resolve before the comparison. */
    public function test_restore_connection_sees_through_host_aliases_and_urls(): void
    {
        $pg = ['driver' => 'pgsql', 'port' => '5999', 'database' => 'prod', 'username' => 'u', 'password' => 'p'];
        $default = fn (array $c) => config(['database.default' => 'a3_default', 'database.connections.a3_default' => $c + $pg]);
        $why = function (array $c) use ($pg): ?string {
            config(['database.connections.a3_restore' => $c + $pg]);

            return RestoreConnection::refusal('a3_restore');
        };
        $original = config('database.default');
        try {
            $default(['host' => '127.0.0.1']);
            foreach (['localhost', 'LOCALHOST', 'localhost.', '0.0.0.0', '127.1', '::1', '[::1]', '0:0:0:0:0:0:0:1', (string) gethostname()] as $alias) {
                $this->assertStringContainsString('same database', (string) $why(['host' => $alias]), $alias);
            }
            $this->assertStringContainsString('same database', (string) $why(['host' => '10.9.8.7', 'url' => 'postgres://x:y@localhost:5999/prod']), 'restore URL');
            $this->assertNull($why(['host' => '127.0.0.1', 'port' => '6000']), 'a copy on another port');
            $this->assertNull($why(['host' => '127.0.0.1', 'database' => 'copy']), 'a copy in another database');
            $this->assertNull($why(['host' => '127.0.0.1', 'url' => 'pgsql://x:y@10.9.8.7:5999/prod']), 'the URL wins over the host');
            $this->assertStringContainsString('malformed', (string) $why(['url' => 'pgsql:///x:y@:bad']));

            $default(['host' => 'unused.invalid', 'port' => '1', 'database' => 'laravel', 'url' => 'postgresql://x:y@127.0.0.1:5999/prod']);
            $this->assertStringContainsString('same database', (string) $why(['host' => 'localhost']), 'default by DB_URL');
            $default(['host' => null, 'write' => ['host' => ['10.1.1.1']], 'read' => ['host' => ['127.0.0.1']]]);
            $this->assertStringContainsString('same database', (string) $why(['host' => '::1']), 'the default\'s read host');
        } finally {
            config(['database.default' => $original]);
        }
    }

    /** A scratch sqlite "restored copy" with two tenants' rows (stores → customers → orders → order_items). */
    private function scratchCopy(): array
    {
        $this->scratch = (string) tempnam(sys_get_temp_dir(), 'restore').'.sqlite';
        touch($this->scratch);
        config(['database.connections.pgsql_restore' => ['driver' => 'sqlite', 'database' => $this->scratch, 'prefix' => '', 'foreign_key_constraints' => true]]);
        DB::purge('pgsql_restore');
        $db = DB::connection('pgsql_restore');
        $db->statement('create table tenants (id char(26) primary key, name text)');
        $db->statement('create table stores (id char(26) primary key, tenant_id char(26) not null references tenants(id), name text)');
        $db->statement('create table customers (id char(26) primary key, tenant_id char(26) not null references tenants(id), name text, note text)');
        $db->statement('create table orders (id char(26) primary key, tenant_id char(26) not null references tenants(id), store_id char(26) references stores(id), customer_id char(26) references customers(id), total_amount integer, paid boolean)');
        $db->statement('create table order_items (id char(26) primary key, tenant_id char(26) not null references tenants(id), order_id char(26) references orders(id), qty integer)');
        $ids = [];
        foreach (['a', 'b'] as $t) {
            $tenant = strtolower((string) Str::ulid());
            $store = strtolower((string) Str::ulid());
            $customer = strtolower((string) Str::ulid());
            $db->table('tenants')->insert(['id' => $tenant, 'name' => $t]);
            $db->table('stores')->insert(['id' => $store, 'tenant_id' => $tenant, 'name' => 'Store '.$t]);
            $db->table('customers')->insert(['id' => $customer, 'tenant_id' => $tenant, 'name' => 'Rahim, "the" buyer', 'note' => null]);
            for ($i = 0; $i < 2; $i++) {
                $order = strtolower((string) Str::ulid());
                $db->table('orders')->insert(['id' => $order, 'tenant_id' => $tenant, 'store_id' => $store, 'customer_id' => $customer, 'total_amount' => 1000 + $i, 'paid' => true]);
                $db->table('order_items')->insert(['id' => strtolower((string) Str::ulid()), 'tenant_id' => $tenant, 'order_id' => $order, 'qty' => 2]);
            }
            $ids[$t] = $tenant;
        }

        return $ids;
    }

    public function test_export_tenant_rows_one_tenant_in_fk_order(): void
    {
        $ids = $this->scratchCopy();
        $out = $this->out();
        $this->artisan('backups:export-tenant-rows', ['tenant' => $ids['a'], '--connection' => 'pgsql_restore', '--out' => $out,
            '--tables' => ['order_items', 'orders', 'customers', 'stores'], '--target' => '2026-11-29T10:00:00Z'])->assertSuccessful();
        $manifest = json_decode((string) file_get_contents($out.'/manifest.json'), true);
        $this->assertSame($ids['a'], $manifest['tenant_id']);
        $this->assertSame('2026-11-29T10:00:00Z', $manifest['target']);
        $this->assertSame(['stores', 'customers', 'orders', 'order_items'], $manifest['order'], 'referenced tables first');
        $this->assertSame(['stores' => 1, 'customers' => 1, 'orders' => 2, 'order_items' => 2], $manifest['counts']);
        $orders = array_map('str_getcsv', file($out.'/003_orders.csv', FILE_IGNORE_NEW_LINES));
        $this->assertSame(['id', 'tenant_id', 'store_id', 'customer_id', 'total_amount', 'paid'], $orders[0]);
        $this->assertCount(3, $orders);
        foreach (array_slice($orders, 1) as $row) {
            $this->assertSame($ids['a'], $row[1]);
        }
        $all = '';
        foreach (glob($out.'/*.csv') ?: [] as $f) {
            $all .= file_get_contents($f);
        }
        $this->assertStringNotContainsString($ids['b'], $all, 'only that tenant');
        $customers = file_get_contents($out.'/002_customers.csv');
        $this->assertStringContainsString('\\N', $customers, 'NULL marker');
        $this->assertStringContainsString('"Rahim, ""the"" buyer"', $customers);

        $this->artisan('backups:export-tenant-rows', ['tenant' => $ids['a'], '--connection' => 'pgsql_restore', '--tables' => ['tenants']])->assertFailed();
        $this->artisan('backups:export-tenant-rows', ['tenant' => strtolower((string) Str::ulid()), '--connection' => 'pgsql_restore'])->assertFailed();
        $this->artisan('backups:export-tenant-rows', ['tenant' => 'nope', '--connection' => 'pgsql_restore'])->assertFailed();
    }

    /** S4: private from the first moment, never over an existing file. */
    public function test_export_files_are_private_and_never_overwrite(): void
    {
        $ids = $this->scratchCopy();
        $base = $this->out();
        $run = fn (string $out) => $this->artisan('backups:export-tenant-rows', ['tenant' => $ids['a'], '--connection' => 'pgsql_restore', '--out' => $out, '--tables' => ['stores']]);
        $mode = function (string $path): string {
            clearstatcache();

            return sprintf('%04o', fileperms($path) & 07777);
        };
        $before = umask(0022);
        try {
            // modes while the first file is being written (after the copy is read), not only at the end
            $during = [];
            DB::listen(function ($query) use (&$during, $base, $mode): void {
                foreach (str_contains($query->sql, '"stores"') ? (glob($base.'/new/deep/*.csv') ?: []) : [] as $file) {
                    $during[] = $mode($file);
                }
            });
            $run($base.'/new/deep/')->assertSuccessful();
            $this->assertNotSame([], $during);
            $this->assertSame(['0600'], array_values(array_unique($during)));
            foreach ([$base, $base.'/new', $base.'/new/deep'] as $dir) {
                $this->assertSame('0700', $mode($dir), $dir);
            }
            foreach (['001_stores.csv', 'manifest.json'] as $file) {
                $this->assertSame('0600', $mode($base.'/new/deep/'.$file));
            }
            $this->assertSame(0022, umask(), 'restored after a run');

            $written = file_get_contents($base.'/new/deep/001_stores.csv');
            $run($base.'/new/deep')->expectsOutputToContain('overwrite')->assertFailed();
            $this->assertSame($written, file_get_contents($base.'/new/deep/001_stores.csv'));
            $this->assertSame(0022, umask(), 'restored after a refusal');

            foreach ([0750, 0705, 0711] as $open) {
                mkdir($dir = $base.'/open-'.decoct($open));
                chmod($dir, $open);
                $run($dir)->expectsOutputToContain('group or others')->assertFailed();
                $this->assertSame([], glob($dir.'/*'));
            }
            mkdir($base.'/real', 0700);
            symlink($base.'/real', $base.'/link');
            $run($base.'/link')->expectsOutputToContain('symlink')->assertFailed();
            $run($base.'/link/')->expectsOutputToContain('symlink')->assertFailed();
            symlink($base.'/elsewhere', $base.'/real/manifest.json'); // dangling
            $run($base.'/real')->expectsOutputToContain('overwrite')->assertFailed();
            $this->assertFileDoesNotExist($base.'/elsewhere');
            if (fileowner('/') === 0 && fileowner($base) !== 0) {
                $run('/usr')->expectsOutputToContain('another user')->assertFailed();
            }
            $run($base.'/real')->assertFailed();
            unlink($base.'/real/manifest.json');
            $run($base.'/real')->assertSuccessful(); // an existing private directory of ours
        } finally {
            umask($before);
        }
    }

    /** R9: two different people, checked by user id; audit row and note are saved together. */
    public function test_record_tenant_recovery_needs_a_second_person_and_is_atomic(): void
    {
        $tenant = Tenant::factory()->create();
        $operator = $this->staffUser(PlatformRole::Support, ['email' => 'oncall@storeplix.test']);
        $reviewer = $this->staffUser(PlatformRole::SuperAdmin, ['email' => 'second@storeplix.test']);
        $this->staffUser(PlatformRole::ReadOnly, ['email' => 'viewer@storeplix.test']);
        $this->staffUser(PlatformRole::SuperAdmin, ['email' => 'gone@storeplix.test', 'platform_disabled_at' => now()]);
        $incident = app(IncidentService::class)->open(['title' => 'Orders lost for one shop', 'severity' => 'sev2', 'components' => ['postgres'],
            'status' => 'investigating', 'body' => 'A shop lost orders.'], $operator);
        $args = ['tenant' => $tenant->id, '--incident' => $incident->reference(), '--operator' => 'oncall@storeplix.test',
            '--reviewer' => 'Second@storeplix.test', '--tables' => 'orders', '--rows' => '12', '--target' => '2026-11-29T09:30:00Z', '--reason' => 'Mistake'];
        $audits = fn () => $this->platformQuery(AuditLog::class)->where('action', RecordTenantRecoveryCommand::ACTION);
        $notes = fn () => ObservabilityDb::query(IncidentUpdate::class)->where('incident_id', $incident->id)->where('kind', 'note');

        foreach (['', 'nobody@storeplix.test', 'viewer@storeplix.test', 'gone@storeplix.test'] as $bad) {
            $this->artisan('backups:record-tenant-recovery', ['--reviewer' => $bad] + $args)->expectsOutputToContain('--reviewer must be the email')->assertFailed();
        }
        $this->artisan('backups:record-tenant-recovery', ['--reviewer' => ' ONCALL@storeplix.test '] + $args)->expectsOutputToContain('different person')->assertFailed();
        $this->artisan('backups:record-tenant-recovery', ['--tables' => 'orders,orders', '--rows' => '1,2'] + $args)->expectsOutputToContain('once')->assertFailed();
        $this->assertSame([0, 0], [$audits()->count(), $notes()->count()]);

        // the note cannot be saved → no audit row either
        IncidentUpdate::creating(fn () => throw new RuntimeException('note failed'));
        try {
            $this->artisan('backups:record-tenant-recovery', $args)->run();
            $this->fail('The note error must reach the operator.');
        } catch (RuntimeException $e) {
            $this->assertSame('note failed', $e->getMessage());
        }
        $this->assertSame(0, $audits()->count(), 'rolled back with the note');
        IncidentUpdate::flushEventListeners();

        $this->artisan('backups:record-tenant-recovery', $args)->assertSuccessful();
        $log = $audits()->sole();
        $this->assertSame([$tenant->id, 'platform_user', $operator->id, $reviewer->id],
            [$log->tenant_id, $log->actor_type, $log->actor_id, $log->meta['reviewer_id']]);
        $this->assertStringNotContainsString('@', (string) json_encode($log->meta), 'ids, not emails');
        $this->assertStringContainsString('Operator: oncall@storeplix.test. Reviewer: second@storeplix.test.', $notes()->sole()->body);
    }

    public function test_record_tenant_recovery_audit_row_and_incident_note(): void
    {
        $tenant = Tenant::factory()->create();
        $operator = $this->staffUser(PlatformRole::Support, ['email' => 'oncall@storeplix.test']);
        $this->staffUser(PlatformRole::SuperAdmin, ['email' => 'second@storeplix.test']);
        $readOnly = $this->staffUser(PlatformRole::ReadOnly, ['email' => 'viewer@storeplix.test']);
        $disabled = $this->staffUser(PlatformRole::SuperAdmin, ['email' => 'gone@storeplix.test', 'platform_disabled_at' => now()]);
        $incident = app(IncidentService::class)->open(['title' => 'Orders lost for one shop', 'severity' => 'sev2', 'components' => ['postgres'],
            'status' => 'investigating', 'body' => 'A shop lost orders.'], $operator);
        $ref = $incident->reference();
        $args = ['tenant' => $tenant->id, '--incident' => $ref, '--operator' => 'OnCall@storeplix.test', '--reviewer' => 'second@storeplix.test', '--tables' => 'orders,order_items',
            '--rows' => '12,30', '--target' => '2026-11-29T09:30:00Z', '--reason' => 'Shop deleted orders by mistake; token=abc123secret'];

        foreach ([
            ['--operator' => 'viewer@storeplix.test'], ['--operator' => 'gone@storeplix.test'], ['--operator' => 'nobody@storeplix.test'],
            ['--incident' => 'INC-9999'], ['--incident' => 'nope'], ['--tables' => 'orders,tenants'], ['--rows' => '12'.',30,4'],
            ['--rows' => 'x'], ['--target' => ''], ['--reason' => ''], ['tenant' => strtolower((string) Str::ulid())],
        ] as $override) {
            $this->artisan('backups:record-tenant-recovery', $override + $args)->assertFailed();
        }
        $this->assertSame(0, $this->platformQuery(AuditLog::class)->where('action', RecordTenantRecoveryCommand::ACTION)->count());

        $this->artisan('backups:record-tenant-recovery', $args)->assertSuccessful();
        $log = $this->platformQuery(AuditLog::class)->where('action', RecordTenantRecoveryCommand::ACTION)->sole();
        $this->assertSame($tenant->id, $log->tenant_id);
        $this->assertSame('platform_user', $log->actor_type);
        $this->assertSame($operator->id, $log->actor_id);
        $this->assertSame('tenant', $log->subject_type);
        $this->assertSame($ref, $log->meta['incident']);
        $this->assertSame(['orders', 'order_items'], $log->meta['tables']);
        $this->assertSame(['orders' => 12, 'order_items' => 30], $log->meta['rows']);
        $this->assertSame(42, $log->meta['total_rows']);
        $this->assertSame('2026-11-29T09:30:00Z', $log->meta['target_time']);
        $this->assertSame('support', $log->meta['platform_role']);
        $this->assertStringNotContainsString('abc123secret', (string) json_encode($log->meta));

        $note = ObservabilityDb::query(IncidentUpdate::class)->where('incident_id', $incident->id)->where('kind', 'note')->sole();
        $this->assertNull($note->author_id, 'System note');
        $this->assertStringContainsString('orders, order_items (42 rows)', $note->body);
        $this->assertStringContainsString('2026-11-29 09:30 UTC', $note->body);

        // a single total works too
        $this->artisan('backups:record-tenant-recovery', ['--rows' => '7', '--incident' => 'inc-'.$incident->number] + $args)->assertSuccessful();
        $this->assertSame(['total' => 7], $this->platformQuery(AuditLog::class)->where('action', RecordTenantRecoveryCommand::ACTION)->latest('created_at')->latest('id')->first()->meta['rows']);
        unset($readOnly, $disabled);
    }

    public function test_verify_restore_needs_postgres_and_a_valid_target(): void
    {
        config(['database.connections.pgsql_restore.host' => '10.9.8.7', 'database.connections.pgsql_restore.database' => 'storeplix_drill']);
        $this->artisan('backups:verify-restore', ['--target' => 'not a time'])->assertFailed();
        // not PostgreSQL (or, on the sqlite test database, the same database): refused either way
        config(['database.connections.scratch_sqlite' => ['driver' => 'sqlite', 'database' => ':memory:', 'prefix' => '']]);
        $this->artisan('backups:verify-restore', ['--connection' => 'scratch_sqlite'])->assertFailed();
    }
}
