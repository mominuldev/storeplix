<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9D §2.5 / §4.1 (P9D-5, S391): grouped CSP violation counts per UTC hour × (app, disposition, directive, blocked
 * origin, page template). No URL, host, tenant, store, IP or user agent column exists. Kept 30 days
 * (`security:prune-csp-reports`). Platform table (RlsTables::PLATFORM), no grant to the app role: written by
 * `security:flush-csp-reports` (scheduler, admin connection); the intake itself only increments Redis.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('csp_violation_counts', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->timestampTz('hour_start');
            $table->string('app', 12);
            $table->string('disposition', 8);
            $table->string('directive', 32);
            $table->string('blocked', 270);
            $table->string('page', 120);
            $table->bigInteger('count')->default(0);
            $table->timestampTz('updated_at')->nullable();

            $table->unique(['hour_start', 'app', 'disposition', 'directive', 'blocked', 'page'], 'csp_violation_counts_group_unique');
            $table->index(['hour_start', 'app']);
        });

        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql') {
            return;
        }
        $db->statement("ALTER TABLE csp_violation_counts ADD CONSTRAINT csp_violation_counts_app_check CHECK (app IN ('storefront','merchant','admin'))");
        $db->statement("ALTER TABLE csp_violation_counts ADD CONSTRAINT csp_violation_counts_disposition_check CHECK (disposition IN ('enforce','report'))");
        $db->statement('ALTER TABLE csp_violation_counts ADD CONSTRAINT csp_violation_counts_count_check CHECK (count >= 0)');
        if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            $db->statement('REVOKE ALL ON csp_violation_counts FROM '.RlsPolicies::APP_ROLE);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('csp_violation_counts');
    }
};
