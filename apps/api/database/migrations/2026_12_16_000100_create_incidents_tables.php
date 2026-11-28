<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9A §11 (P9A-24, P9A-26, P9A-27): platform incidents and their timeline. No tenant_id, no RLS
 * (RlsTables::PLATFORM); the app role has no grant at all (admin routes and the scheduler use the admin (BYPASSRLS) connection).
 * One open alert incident per rule + component (partial unique index, race-safe `ON CONFLICT DO NOTHING`).
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('incidents', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->bigInteger('number')->unique();
            $table->string('title', 120);
            $table->string('severity', 4);
            $table->string('status', 16);
            $table->string('source', 8);
            $table->string('alert_rule', 32)->nullable();
            $table->string('alert_component', 40)->nullable();
            $table->jsonb('components');
            $table->foreignUlid('owner_id')->nullable()->constrained('users')->nullOnDelete();
            $table->foreignUlid('opened_by')->nullable()->constrained('users')->nullOnDelete();
            $table->foreignUlid('resolved_by')->nullable()->constrained('users')->nullOnDelete();
            $table->timestampTz('started_at');
            $table->timestampTz('identified_at')->nullable();
            $table->timestampTz('monitoring_at')->nullable();
            $table->timestampTz('resolved_at')->nullable();
            $table->timestampTz('impact_ended_at')->nullable();
            $table->string('cause', 16)->nullable();
            $table->text('resolution_summary')->nullable();
            $table->timestampTz('alert_cleared_at')->nullable();
            $table->timestampTz('last_update_at')->nullable();
            $table->integer('revision')->default(1);
            $table->timestampsTz();
        });
        DB::statement('CREATE INDEX incidents_started_index ON incidents (started_at DESC, id DESC)');
        DB::statement('CREATE INDEX incidents_status_started_index ON incidents (status, started_at DESC)');
        DB::statement('CREATE INDEX incidents_severity_started_index ON incidents (severity, started_at DESC)');
        DB::statement("CREATE UNIQUE INDEX incidents_open_alert_unique ON incidents (alert_rule, alert_component) WHERE status <> 'resolved' AND source = 'alert'");

        Schema::create('incident_updates', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->foreignUlid('incident_id')->constrained('incidents')->cascadeOnDelete();
            $table->string('kind', 16);
            $table->string('status', 16);
            $table->text('body');
            $table->foreignUlid('author_id')->nullable()->constrained('users')->nullOnDelete();
            $table->timestampTz('created_at');

            $table->index(['incident_id', 'created_at', 'id']);
        });

        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql') {
            return;
        }
        $db->statement('CREATE SEQUENCE IF NOT EXISTS incident_number_seq START 1');
        foreach ([
            "incidents ADD CONSTRAINT incidents_severity_check CHECK (severity IN ('sev1','sev2','sev3'))",
            "incidents ADD CONSTRAINT incidents_status_check CHECK (status IN ('investigating','identified','monitoring','resolved'))",
            "incidents ADD CONSTRAINT incidents_source_check CHECK (source IN ('manual','alert'))",
            "incidents ADD CONSTRAINT incidents_alert_check CHECK ((source = 'alert') = (alert_rule IS NOT NULL))",
            "incidents ADD CONSTRAINT incidents_resolved_check CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))",
            "incidents ADD CONSTRAINT incidents_cause_check CHECK (cause IS NULL OR cause IN ('provider','code_or_deploy','infrastructure','unknown'))",
            "incidents ADD CONSTRAINT incidents_components_check CHECK (jsonb_typeof(components) = 'array' AND jsonb_array_length(components) BETWEEN 1 AND 20)",
            "incident_updates ADD CONSTRAINT incident_updates_kind_check CHECK (kind IN ('status_change','update','note'))",
            "incident_updates ADD CONSTRAINT incident_updates_status_check CHECK (status IN ('investigating','identified','monitoring','resolved'))",
            'incident_updates ADD CONSTRAINT incident_updates_body_check CHECK (char_length(body) BETWEEN 1 AND 5000)',
        ] as $statement) {
            $db->statement("ALTER TABLE {$statement}");
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            foreach (['incidents', 'incident_updates'] as $table) {
                $db->statement("REVOKE ALL ON {$table} FROM ".RlsPolicies::APP_ROLE);
            }
            $db->statement('REVOKE ALL ON SEQUENCE incident_number_seq FROM '.RlsPolicies::APP_ROLE);
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE)) {
            $db->statement('GRANT USAGE, SELECT ON SEQUENCE incident_number_seq TO '.RlsPolicies::ADMIN_ROLE);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('incident_updates');
        Schema::dropIfExists('incidents');
        if (DB::getDriverName() === 'pgsql') {
            DB::statement('DROP SEQUENCE IF EXISTS incident_number_seq');
        }
    }
};
