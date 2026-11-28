<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9A §11 (P9A-20): one row per monitored component (cards + `queue:{name}`) per finished 5-minute bucket, kept
 * 30 days (`health:prune`). Platform table (RlsTables::PLATFORM), no grant to the app role; the scheduler and the admin
 * routes use the admin (BYPASSRLS) connection. Upserted on (component, bucket_start), so re-running a rollup is harmless.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('health_samples', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->string('component', 40);
            $table->timestampTz('bucket_start');
            $table->string('status', 12);
            $table->smallInteger('observations')->default(0);
            $table->smallInteger('up_observations')->default(0);
            $table->integer('calls')->nullable();
            $table->integer('errors')->nullable();
            $table->integer('p95_ms')->nullable();
            $table->jsonb('metrics')->default('{}');
            $table->timestampTz('created_at')->nullable();

            $table->unique(['component', 'bucket_start']);
            $table->index('bucket_start');
        });

        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql') {
            return;
        }
        $db->statement("ALTER TABLE health_samples ADD CONSTRAINT health_samples_status_check CHECK (status IN ('operational','degraded','down','unknown'))");
        if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            $db->statement('REVOKE ALL ON health_samples FROM '.RlsPolicies::APP_ROLE);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('health_samples');
    }
};
