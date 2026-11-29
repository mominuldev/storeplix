<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9B §12.3 (P9B-7, P9B-8): one row per pgBackRest run reported by the backup host. Platform table
 * (RlsTables::PLATFORM, no tenant_id, no RLS). Rows are immutable: the app role may only SELECT and INSERT (the report
 * endpoint inserts `ON CONFLICT DO NOTHING` on run_id); `backups:prune` deletes old archive checks on the admin
 * connection.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('backup_runs', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->string('run_id', 80)->unique();
            $table->string('kind', 16);
            $table->string('status', 12);
            $table->string('label', 64)->nullable();
            $table->bigInteger('size_bytes')->nullable();
            $table->string('error', 200)->nullable();
            $table->string('reporter', 64)->nullable();
            $table->string('tool_version', 32)->nullable();
            $table->timestampTz('started_at');
            $table->timestampTz('finished_at');
            $table->integer('duration_seconds');
            $table->timestampTz('created_at');
        });
        DB::statement('CREATE INDEX backup_runs_finished_index ON backup_runs (finished_at DESC, id DESC)');
        DB::statement('CREATE INDEX backup_runs_kind_finished_index ON backup_runs (kind, finished_at DESC, id DESC)');
        DB::statement('CREATE INDEX backup_runs_status_finished_index ON backup_runs (status, finished_at DESC)');

        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql') {
            return;
        }
        foreach ([
            "backup_runs_kind_check CHECK (kind IN ('full','differential','expire','archive_check'))",
            "backup_runs_status_check CHECK (status IN ('succeeded','failed'))",
            'backup_runs_finished_check CHECK (finished_at >= started_at)',
        ] as $constraint) {
            $db->statement("ALTER TABLE backup_runs ADD CONSTRAINT {$constraint}");
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            $db->statement('REVOKE ALL ON backup_runs FROM '.RlsPolicies::APP_ROLE);
            $db->statement('GRANT SELECT, INSERT ON backup_runs TO '.RlsPolicies::APP_ROLE);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('backup_runs');
    }
};
