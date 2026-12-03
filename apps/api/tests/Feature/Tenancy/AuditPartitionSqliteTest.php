<?php

declare(strict_types=1);

namespace Tests\Feature\Tenancy;

use App\Domain\Tenancy\Database\AuditPartitions;
use App\Domain\Tenancy\Models\AuditLog;
use App\Domain\Tenancy\Support\AuditLogger;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;
use PHPUnit\Framework\Attributes\Group;
use Tests\TestCase;

/** PHASE-9C §3.1 / Q419: sqlite keeps the plain audit_logs table; the partition tools are no-ops there. */
#[Group('scale')]
class AuditPartitionSqliteTest extends TestCase
{
    use RefreshDatabase;

    public function test_sqlite_keeps_the_plain_table(): void
    {
        if (DB::connection()->getDriverName() !== 'sqlite') {
            $this->markTestSkipped('sqlite only (Postgres: AuditPartitionTest).');
        }
        $this->assertTrue(Schema::hasTable('audit_logs'));
        $this->assertFalse(Schema::hasTable('audit_logs_legacy'));
        $this->assertNull(AuditPartitions::status(DB::connection()));
        $this->artisan('audit:ensure-partitions')->assertSuccessful();
        $this->artisan('audit:ensure-partitions', ['--months' => '0'])->assertExitCode(2);
        $log = app(AuditLogger::class)->log('test.sqlite', tenantId: false, system: true);
        $this->assertSame(1, AuditLog::query()->whereKey($log->id)->count());
    }
}
