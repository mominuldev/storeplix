<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\RestoreGuardFixtures;
use Tests\TestCase;

/**
 * PHASE-9B S374 (A3) with more than one real server. Not in the `backups` group: api-rls fails on a skip, and CI has one
 * server. Run by hand on loopback with BACKUPS_TEST_COPY_PORT = a server made from the test server with pg_basebackup
 * (same system identifier and database names) and BACKUPS_TEST_STANDBY_PORT = a streaming standby of it.
 */
#[Group('backups-servers')]
#[Group('security')]
class RestoreConnectionServersTest extends TestCase
{
    use RefreshDatabase, RestoreGuardFixtures;

    /** A real copy of the whole server: same system identifier AND same database, but another server. */
    public function test_a_base_backup_copy_is_allowed(): void
    {
        $port = (string) env('BACKUPS_TEST_COPY_PORT', '');
        if ($port === '') {
            $this->markTestSkipped('Needs BACKUPS_TEST_COPY_PORT (a pg_basebackup copy of the test server).');
        }
        $this->restore(['host' => '127.0.0.1', 'port' => $port]);
        $id = fn (string $name) => DB::connection($name)->selectOne('select system_identifier::text as id from pg_control_system()')->id;
        $this->assertSame($id($this->default), $id('guard_restore'));
        $this->assertNull($this->refused());
    }

    /** A standby does not share the primary's locks, so it is refused on either side. */
    public function test_a_read_replica_is_refused_on_either_side(): void
    {
        $port = (string) env('BACKUPS_TEST_STANDBY_PORT', '');
        if ($port === '') {
            $this->markTestSkipped('Needs BACKUPS_TEST_STANDBY_PORT (a standby of the test server).');
        }
        $this->restore(['host' => '127.0.0.1', 'port' => $port]);
        $this->assertStringContainsString('still in recovery', (string) $this->refused());
        $this->useDefault(['host' => '127.0.0.1', 'port' => $port]);
        $this->restore();
        $this->assertStringContainsString('standby of the same cluster', (string) $this->refused());
        // as the comparison source a replica is fine
        $this->useDefault(['host' => 'verify.invalid', 'url' => null]);
        $this->copy();
        config(['database.connections.guard_compare' => ['host' => '127.0.0.1', 'port' => $port] + $this->settings]);
        $this->assertNull($this->refused('guard_compare'));
    }
}
