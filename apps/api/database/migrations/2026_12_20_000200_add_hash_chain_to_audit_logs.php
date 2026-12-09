<?php

declare(strict_types=1);

use App\Domain\Security\AuditChain\AuditChainSql;
use App\Domain\Tenancy\Database\AuditPartitions;
use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9D §4.1 – §4.4 (P9D-15 – P9D-19, P9D-27; S399 – S402): hash-chained audit log.
 *
 * 1. `audit_logs` gains request_id + the chain columns (nullable, no default: metadata-only on Postgres, propagated by the
 *    partitioned parent to every partition incl. audit_logs_legacy / audit_logs_default).
 * 2. `audit_chain_settings` (one row: the cutover instant; rows created before it stay unchained, "legacy") and the
 *    platform tables heads / checkpoints / anchors / verifications (no RLS, no app-role privilege).
 * 3. Postgres only (no-op on sqlite, where AuditSealer seals in PHP): the sealer index (never covers legacy rows), the
 *    chain-order index, canonical v1 + `audit_logs_seal(int)` (SECURITY DEFINER, owner, fixed search_path, EXECUTE for
 *    storeplix_admin only), the guard trigger on the parent (inherited by every partition, also future ones), and
 *    REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM storeplix_admin (the app role never had them).
 *
 * Forward-only once merged; down() exists for local rollbacks / CI only.
 */
return new class extends Migration
{
    private const PLATFORM_TABLES = ['audit_chain_settings', 'audit_chain_heads', 'audit_chain_checkpoints', 'audit_chain_anchors', 'audit_chain_verifications'];

    public function up(): void
    {
        Schema::table('audit_logs', function (Blueprint $table) {
            $table->string('request_id', 64)->nullable();
            $table->string('chain_key', 26)->nullable();
            $table->bigInteger('chain_seq')->nullable();
            $table->char('prev_hash', 64)->nullable();
            $table->char('row_hash', 64)->nullable();
            $table->smallInteger('hash_version')->nullable();
            $table->timestampTz('sealed_at')->nullable();
        });

        Schema::create('audit_chain_settings', function (Blueprint $table) {
            $table->smallInteger('id')->primary();
            $table->timestampTz('cutover_at');
            $table->timestampTz('updated_at')->nullable();
        });

        Schema::create('audit_chain_heads', function (Blueprint $table) {
            $table->string('chain_key', 26)->primary();
            $table->bigInteger('seq');
            $table->char('hash', 64);
            $table->timestampTz('sealed_through_created_at')->nullable();
            $table->timestampTz('updated_at')->nullable();
        });

        Schema::create('audit_chain_checkpoints', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->string('chain_key', 26);
            $table->bigInteger('seq');
            $table->char('hash', 64);
            $table->timestampTz('created_at');
            $table->unique(['chain_key', 'seq']);
            $table->index('created_at');
        });

        Schema::create('audit_chain_anchors', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->date('anchor_date')->unique();
            $table->integer('heads_count');
            $table->char('anchor_hash', 64);
            $table->string('object_path', 200)->nullable();
            $table->timestampTz('created_at');
        });

        Schema::create('audit_chain_verifications', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->bigInteger('number')->unique();
            $table->string('scope', 12);
            $table->char('tenant_id', 26)->nullable(); // the verified tenant (scope = tenant), a subject reference, not an owner
            $table->string('status', 10);
            $table->string('triggered_by_type', 10);
            $table->char('triggered_by_id', 26)->nullable();
            $table->bigInteger('rows_total')->nullable();
            $table->bigInteger('rows_checked')->default(0);
            $table->integer('chains_checked')->default(0);
            $table->bigInteger('legacy_rows_skipped')->default(0);
            $table->json('breaks')->nullable();
            $table->string('error_code', 32)->nullable();
            $table->timestampTz('queued_at');
            $table->timestampTz('started_at')->nullable();
            $table->timestampTz('finished_at')->nullable();
            $table->timestampTz('progress_at')->nullable();
            $table->index(['status', 'finished_at']);
        });

        $db = DB::connection();
        $db->table('audit_chain_settings')->insert([
            'id' => 1,
            'cutover_at' => now()->utc()->startOfSecond(),
            'updated_at' => now(),
        ]);

        if ($db->getDriverName() !== 'pgsql') {
            Schema::table('audit_logs', function (Blueprint $table) {
                $table->index(['chain_key', 'chain_seq'], 'audit_logs_chain_order_index');
                $table->index(['row_hash', 'created_at'], 'audit_logs_unsealed_index');
            });

            return;
        }

        $db->statement("SET LOCAL timezone = 'UTC'");
        // OWNED BY: dropped with the table (migrate:fresh drops tables only).
        $db->statement('DROP SEQUENCE IF EXISTS audit_chain_verifications_number_seq');
        $db->statement('CREATE SEQUENCE audit_chain_verifications_number_seq OWNED BY audit_chain_verifications.number');
        $db->statement("ALTER TABLE audit_chain_verifications ADD CONSTRAINT audit_chain_verifications_scope_check CHECK (scope IN ('incremental','full','tenant'))");
        $db->statement("ALTER TABLE audit_chain_verifications ADD CONSTRAINT audit_chain_verifications_status_check CHECK (status IN ('queued','running','passed','failed','error'))");
        $db->statement("ALTER TABLE audit_chain_verifications ADD CONSTRAINT audit_chain_verifications_trigger_check CHECK (triggered_by_type IN ('schedule','staff'))");
        // §4.1: at most one verification queued or running.
        $db->statement("CREATE UNIQUE INDEX audit_chain_verifications_single_flight ON audit_chain_verifications ((true)) WHERE status IN ('queued','running')");
        $db->statement('ALTER TABLE audit_chain_settings ADD CONSTRAINT audit_chain_settings_single_row CHECK (id = 1)');

        AuditChainSql::installIndexes($db);
        AuditChainSql::installFunctions($db);
        AuditChainSql::installGuard($db);
        AuditChainSql::applyGrants($db, self::PLATFORM_TABLES);
    }

    public function down(): void
    {
        $db = DB::connection();
        if ($db->getDriverName() === 'pgsql') {
            AuditChainSql::uninstall($db);
            if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE)) {
                // As before 9d-B (PHASE-9C §3.2): the admin role kept UPDATE / DELETE on the parent.
                $db->statement('GRANT UPDATE, DELETE ON audit_logs TO '.RlsPolicies::ADMIN_ROLE);
            }
            $db->statement('DROP SEQUENCE IF EXISTS audit_chain_verifications_number_seq');
        } else {
            Schema::table('audit_logs', function (Blueprint $table) {
                $table->dropIndex('audit_logs_chain_order_index');
                $table->dropIndex('audit_logs_unsealed_index');
            });
        }

        foreach (array_reverse(self::PLATFORM_TABLES) as $table) {
            Schema::dropIfExists($table);
        }
        Schema::table('audit_logs', function (Blueprint $table) {
            $table->dropColumn(['request_id', 'chain_key', 'chain_seq', 'prev_hash', 'row_hash', 'hash_version', 'sealed_at']);
        });
        if ($db->getDriverName() === 'pgsql' && AuditPartitions::isPartitioned($db)) {
            AuditPartitions::secureAll($db);
        }
    }
};
