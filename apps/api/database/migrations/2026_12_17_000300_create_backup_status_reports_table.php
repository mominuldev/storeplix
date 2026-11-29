<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9B §12.3 (P9B-9): the backup host's 15-minute snapshot (`pgbackrest info` + `pg_stat_archiver`), kept 7 days
 * (`backups:prune`). Platform table (RlsTables::PLATFORM); the app role may SELECT and INSERT only. Snapshots older
 * than the newest stored one are ignored (reported_at unique).
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('backup_status_reports', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->timestampTz('reported_at')->unique();
            $table->string('reporter', 64)->nullable();
            $table->timestampTz('earliest_recovery_at')->nullable();
            $table->timestampTz('latest_recovery_at')->nullable();
            $table->bigInteger('repo_size_bytes');
            $table->integer('full_count');
            $table->integer('differential_count');
            $table->bigInteger('wal_size_bytes');
            $table->boolean('encrypted');
            $table->jsonb('archiver')->nullable();
            $table->timestampTz('created_at');
        });
        DB::statement('CREATE INDEX backup_status_reports_reported_index ON backup_status_reports (reported_at DESC)');

        $db = DB::connection();
        if ($db->getDriverName() === 'pgsql' && RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            $db->statement('REVOKE ALL ON backup_status_reports FROM '.RlsPolicies::APP_ROLE);
            $db->statement('GRANT SELECT, INSERT ON backup_status_reports TO '.RlsPolicies::APP_ROLE);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('backup_status_reports');
    }
};
