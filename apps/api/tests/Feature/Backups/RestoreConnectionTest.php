<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Backups\Restore\RestoreConnection;
use App\Domain\Backups\Restore\RestoreRefused;
use App\Domain\Backups\Restore\RestoreVerifier;
use Illuminate\Database\Connection;
use Illuminate\Database\QueryException;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Tests\Support\RestoreGuardFixtures;
use Tests\Support\RlsFixtures;
use Tests\TestCase;

/**
 * PHASE-9B S374 on real Postgres servers: the live "is this production?" check of `verify-restore` and
 * `export-tenant-rows` (A3, S6) and a read-only session that survives Laravel's reconnect (A2). The "restored copy" is
 * a second, empty database of the test server: it has the same system identifier, like a real copy.
 */
#[Group('backups')]
#[Group('security')]
class RestoreConnectionTest extends TestCase
{
    use RefreshDatabase, RestoreGuardFixtures, RlsFixtures;

    public function test_every_alias_of_the_default_database_is_refused_by_both_commands(): void
    {
        $this->restore($this->hiddenAlias());
        $this->assertNull(RestoreConnection::refusal('guard_restore'), 'the configuration alone does not show it');
        $this->assertStringContainsString('reaches the same database', (string) $this->refused());

        $this->assertSame(1, Artisan::call('backups:verify-restore', ['--connection' => 'guard_restore', '--json' => true]));
        $this->assertStringContainsString('reaches the same database', Artisan::output());
        $this->assertStringNotContainsString('"checks"', Artisan::output(), 'nothing was read');
        $this->assertSame(1, Artisan::call('backups:export-tenant-rows', ['tenant' => strtolower((string) Str::ulid()), '--connection' => 'guard_restore', '--out' => $this->out()]));
        $this->assertStringContainsString('reaches the same database', Artisan::output());
        $this->assertDirectoryDoesNotExist($this->out());

        // the default given by DB_URL, with other host / port / database settings underneath
        $c = $this->settings;
        $url = sprintf('pgsql://%s:%s@%s:%s/%s', $c['username'], rawurlencode((string) $c['password']), $c['host'], $c['port'], $c['database']);
        $this->useDefault(['url' => $url, 'host' => 'unused.invalid', 'port' => '1', 'database' => 'laravel']);
        $this->assertStringContainsString('reaches the same database', (string) $this->refused());
        $this->restore();
        $this->assertStringContainsString('points at the same database', (string) $this->refused());
    }

    public function test_a_separate_database_is_allowed_and_no_lock_is_left(): void
    {
        $this->copy();
        $this->assertNull($this->refused());
        $this->assertSame('postgres', DB::connection('guard_restore')->getDatabaseName());
        $this->assertSame(0, (int) DB::selectOne("select count(*) as n from pg_locks where locktype = 'advisory' and pid <> pg_backend_pid()
            and database in (select oid from pg_database where datname in ('postgres', current_database()))")->n);
        $this->assertNull(config('database.connections.backups_restore_probe.server_options'), 'the probe is not the restore session');
    }

    public function test_an_unreachable_default_is_allowed_but_one_that_answers_must_be_checkable(): void
    {
        $this->copy();
        foreach ([['host' => 'verify.invalid'], ['host' => '127.0.0.1', 'port' => '1']] as $nowhere) {
            $this->useDefault($nowhere + ['url' => null]);
            $this->assertNull($this->refused(), json_encode($nowhere));
        }
        // it answers, but this login cannot check it: refused, with the way out
        $this->useDefault(['url' => null, 'username' => 'no_such_role_for_the_guard', 'database' => 'no_such_database_for_the_guard']);
        $why = (string) $this->refused();
        $this->assertStringContainsString('answers but could not be checked', $why);
        $this->assertStringContainsString('DB_HOST=verify.invalid', $why);
    }

    /** --compare passes only the platform role's password: that role checks the default's endpoint. */
    public function test_another_role_of_the_same_endpoint_can_check_it(): void
    {
        config(['database.connections.guard_compare' => $this->settings]);
        $this->useDefault(['username' => 'no_such_role_for_the_guard']);
        $this->copy();
        $this->assertNull($this->refused('guard_compare'));
        $this->restore($this->hiddenAlias());
        $this->assertStringContainsString('the default (production) connection', (string) $this->refused('guard_compare'));
    }

    public function test_the_comparison_source_must_be_another_known_database(): void
    {
        $this->useDefault(['host' => 'verify.invalid', 'url' => null]);
        $this->copy();
        $this->assertStringContainsString('Unknown connection', (string) $this->refused('no_such_connection'));
        config(['database.connections.guard_compare' => ['database' => 'postgres'] + $this->settings]);
        $this->assertStringContainsString('comparison source are the same database', (string) $this->refused('guard_compare'));
        config(['database.connections.guard_compare' => ['database' => 'postgres'] + $this->hiddenAlias() + $this->settings]);
        $this->assertStringContainsString('reaches the same database as the comparison source', (string) $this->refused('guard_compare'));
        config(['database.connections.guard_compare' => $this->settings]);
        $this->assertNull($this->refused('guard_compare'));
    }

    /** --compare-connection: ≥ 99.5 % of the source's rows at the target time. */
    public function test_verify_compares_row_counts_with_the_source(): void
    {
        config(['backups.row_count_tables' => ['pg_class']]);
        $this->copy();
        $db = RestoreConnection::open('guard_restore', RestoreVerifier::SESSION);
        $rows = (int) $db->table('pg_class')->count();
        $source = fn (int $n) => new class($db->getPdo(), $n) extends Connection
        {
            public function __construct(mixed $pdo, private readonly int $n)
            {
                parent::__construct($pdo, '', '', ['name' => 'fake_source']);
            }

            public function select($query, $bindings = [], $useReadPdo = true, array $fetchUsing = []): array
            {
                return [(object) ['aggregate' => $this->n]];
            }
        };
        $check = fn (int $n) => (new RestoreVerifier($db, null, $source($n)))->rowCountsSane();
        $this->assertSame([true, '1 tables within 0.5 % of source'], [$check($rows)['passed'], $check($rows)['detail']]);
        $this->assertTrue($check((int) floor($rows / 0.995))['passed']);
        $this->assertFalse($check((int) floor($rows / 0.995) + 2)['passed']);
        $this->assertSame('pg_class 50% below source at target time', $check($rows * 2)['detail']);
    }

    /** A2: Laravel reconnects and retries after 25006; the retry must still be read-only and time-limited. */
    public function test_read_only_and_the_timeout_survive_the_reconnect_and_retry(): void
    {
        $this->copy();
        foreach (['open' => fn () => RestoreConnection::open('guard_restore', RestoreVerifier::SESSION), 'prepare' => fn () => DB::connection('guard_restore')] as $how => $connect) {
            $this->restore(['database' => 'postgres']);
            /** @var Connection $db */
            $db = $connect();
            (new RestoreVerifier($db))->prepare();
            $session = fn () => (array) $db->selectOne("select pg_backend_pid() as pid, current_setting('default_transaction_read_only') as ro,
                current_setting('transaction_read_only') as tx, current_setting('statement_timeout') as timeout");
            $before = $session();
            $this->assertSame(['on', 'on', '1min'], [$before['ro'], $before['tx'], $before['timeout']], $how);
            try {
                $db->statement('create table zz_restore_write (i int)');
                $this->fail($how.': the write went through');
            } catch (QueryException $e) {
                $this->assertSame('25006', (string) $e->getCode());
            }
            $after = $session();
            $this->assertNotSame($before['pid'], $after['pid'], $how.': Laravel reconnected and tried again');
            $this->assertSame(['on', 'on', '1min'], [$after['ro'], $after['tx'], $after['timeout']], $how);
            $this->assertNull($db->selectOne("select to_regclass('public.zz_restore_write') as t")->t);

            // a rolled-back transaction with a local role (check 6) leaves nothing behind, before or after a reconnect
            $db->beginTransaction();
            $db->statement('set local role none');
            $db->rollBack();
            $db->reconnect();
            $this->assertSame(['on', '1min'], [$session()['ro'], $session()['timeout']], $how);
            $this->assertSame(0, $db->transactionLevel());
        }
    }

    public function test_a_reconnect_to_the_default_database_is_refused(): void
    {
        $this->copy();
        $db = RestoreConnection::open('guard_restore');
        $this->assertSame(1, (int) $db->selectOne('select 1 as one')->one);
        // the name now leads to production (DNS, a moved address)
        config(['database.connections.guard_restore' => $this->hiddenAlias() + $this->settings]);
        $db->disconnect();
        foreach ([1, 2] as $try) {
            try {
                $db->selectOne('select 1 as one');
                $this->fail('read from production after a reconnect');
            } catch (RestoreRefused $e) {
                $this->assertStringContainsString('reaches the same database', $e->getMessage(), 'try '.$try);
            }
        }
    }

    public function test_prepare_fails_when_the_session_is_not_guarded(): void
    {
        $open = new class(DB::connection()->getPdo()) extends Connection
        {
            public function __construct(mixed $pdo)
            {
                parent::__construct($pdo, '', '', ['name' => 'guard_restore']);
            }

            public function select($query, $bindings = [], $useReadPdo = true, array $fetchUsing = []): array
            {
                return [(object) ['name' => 'default_transaction_read_only', 'setting' => 'off']];
            }

            public function reconnect(): mixed
            {
                return null;
            }
        };
        $this->restore(['database' => 'postgres']);
        $this->assertThrows(fn () => (new RestoreVerifier($open))->prepare(), RuntimeException::class, 'not read-only');
    }

    /** Two real shops, every tenant table: only one shop's rows, parents before children. */
    public function test_export_on_postgres_writes_one_tenant_in_fk_order(): void
    {
        $this->requireRls(); // only this job commits its rows, so another session can read them
        $shops = $this->twoTenantsWithOrders();
        $a = (string) $shops['a']['tenant']->id;
        $b = (string) $shops['b']['tenant']->id;
        // The test database plays the copy: production cannot be reached, as in a drill.
        $this->restore();
        $this->useDefault(['host' => 'verify.invalid', 'url' => null]);
        $this->assertSame(0, Artisan::call('backups:export-tenant-rows', ['tenant' => $a, '--connection' => 'guard_restore', '--out' => $this->out()]), Artisan::output());
        config(['database.default' => $this->default]);

        $manifest = json_decode((string) file_get_contents($this->out().'/manifest.json'), true);
        $this->assertSame($a, $manifest['tenant_id']);
        $owner = DB::connection((string) config('tenancy.owner_connection'));
        $position = array_flip($manifest['order']);
        $this->assertGreaterThan(50, count($position), 'every tenant table');
        $edges = 0;
        $foreignKeys = $owner->select("select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent from pg_constraint c where c.contype = 'f'");
        $pairs = array_map(fn ($r) => $r->child.'>'.$r->parent, $foreignKeys);
        foreach ($foreignKeys as $fk) {
            $cycle = in_array($fk->parent.'>'.$fk->child, $pairs, true);
            if ($fk->child !== $fk->parent && ! $cycle && isset($position[$fk->child], $position[$fk->parent])) {
                $this->assertLessThan($position[$fk->child], $position[$fk->parent], "{$fk->parent} before {$fk->child}");
                $edges++;
            }
        }
        $this->assertGreaterThan(50, $edges);
        foreach (['stores', 'products', 'product_variants', 'orders', 'order_items', 'customers'] as $table) {
            $this->assertGreaterThan(0, $manifest['counts'][$table], $table);
            $this->assertSame((int) $owner->table($table)->where('tenant_id', $a)->count(), $manifest['counts'][$table], $table);
            $this->assertGreaterThan(0, $owner->table($table)->where('tenant_id', $b)->count(), $table.': the other shop has rows too');
        }
        $files = glob($this->out().'/*.csv') ?: [];
        $this->assertCount(count($position), $files);
        foreach ($files as $file) {
            $this->assertStringNotContainsString($b, (string) file_get_contents($file), basename($file));
            clearstatcache();
            $this->assertSame(0600, fileperms($file) & 0777);
        }
    }
}
