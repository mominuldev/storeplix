<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9B §12.3 (P9B-14 – P9B-17): one row per timed restore drill (DRILL-n from `restore_drill_number_seq`; sqlite:
 * max + 1 in the transaction). Platform table (RlsTables::PLATFORM). Immutable: the app role may SELECT and INSERT
 * and use the sequence — nothing else.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('restore_drills', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->string('run_id', 80)->unique();
            $table->bigInteger('number')->unique();
            $table->timestampTz('started_at');
            $table->timestampTz('finished_at');
            $table->timestampTz('target_time');
            $table->string('result', 8);
            $table->string('run_by', 80)->nullable();
            $table->string('host', 64)->nullable();
            $table->string('restored_from_label', 64)->nullable();
            $table->timestampTz('recovered_to')->nullable();
            $table->integer('restore_seconds')->nullable();
            $table->integer('wal_replay_seconds')->nullable();
            $table->integer('verify_seconds')->nullable();
            $table->integer('total_seconds');
            $table->integer('rto_seconds');
            $table->boolean('within_rto');
            $table->jsonb('checks');
            $table->smallInteger('checks_passed');
            $table->smallInteger('checks_total');
            $table->text('notes')->nullable();
            $table->string('release', 64)->nullable();
            $table->timestampTz('created_at');
        });
        DB::statement('CREATE INDEX restore_drills_started_index ON restore_drills (started_at DESC, id DESC)');
        DB::statement('CREATE INDEX restore_drills_result_started_index ON restore_drills (result, started_at DESC)');

        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql') {
            return;
        }
        $db->statement('CREATE SEQUENCE IF NOT EXISTS restore_drill_number_seq START 1');
        foreach ([
            "restore_drills_result_check CHECK (result IN ('passed','failed'))",
            'restore_drills_notes_check CHECK (notes IS NULL OR char_length(notes) <= 2000)',
            "restore_drills_checks_check CHECK (jsonb_typeof(checks) = 'array')",
            'restore_drills_finished_check CHECK (finished_at >= started_at)',
        ] as $constraint) {
            $db->statement("ALTER TABLE restore_drills ADD CONSTRAINT {$constraint}");
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            $db->statement('REVOKE ALL ON restore_drills FROM '.RlsPolicies::APP_ROLE);
            $db->statement('GRANT SELECT, INSERT ON restore_drills TO '.RlsPolicies::APP_ROLE);
            $db->statement('REVOKE ALL ON SEQUENCE restore_drill_number_seq FROM '.RlsPolicies::APP_ROLE);
            $db->statement('GRANT USAGE ON SEQUENCE restore_drill_number_seq TO '.RlsPolicies::APP_ROLE);
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE)) {
            $db->statement('GRANT USAGE, SELECT ON SEQUENCE restore_drill_number_seq TO '.RlsPolicies::ADMIN_ROLE);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('restore_drills');
        if (DB::getDriverName() === 'pgsql') {
            DB::statement('DROP SEQUENCE IF EXISTS restore_drill_number_seq');
        }
    }
};
