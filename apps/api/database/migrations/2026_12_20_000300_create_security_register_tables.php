<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9D §3, §4.1 (9d-B; P9D-12, P9D-24, P9D-25; S402, S406): dependency audit runs + advisories (pulled from the
 * scheduled GitHub workflow, never the raw file) and the pentest findings register + its append-only history.
 * Platform tables (RlsTables::PLATFORM): no tenant column, no RLS, no app-role privilege; the admin role (scheduler,
 * console, admin API) reads and writes them (findings are deleted only by `security:fake --clear`, dev), and only appends
 * to security_finding_events (a finding's events go with it through the FK cascade).
 */
return new class extends Migration
{
    private const TABLES = ['dependency_audit_runs', 'dependency_advisories', 'security_findings', 'security_finding_events'];

    public function up(): void
    {
        Schema::create('dependency_audit_runs', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->string('source_run_id', 64)->unique();
            $table->string('commit_sha', 64);
            $table->timestampTz('started_at');
            $table->timestampTz('finished_at');
            $table->string('result', 8);
            $table->json('ecosystems');
            $table->json('counts');
            $table->integer('ignored_count')->default(0);
            $table->date('next_ignore_expiry')->nullable();
            $table->timestampTz('fetched_at');
            $table->index('finished_at');
        });

        Schema::create('dependency_advisories', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->string('ecosystem', 10);
            $table->string('package', 214);
            $table->string('advisory_id', 100);
            $table->string('title', 200);
            $table->string('severity', 10);
            $table->string('installed_version', 100);
            $table->string('fixed_version', 100)->nullable();
            $table->boolean('dev_only')->default(false);
            $table->json('apps');
            $table->string('status', 8);
            $table->date('ignored_until')->nullable();
            $table->string('ignore_reason', 300)->nullable();
            $table->string('linked_pr', 200)->nullable();
            $table->timestampTz('first_seen_at');
            $table->timestampTz('last_seen_at');
            $table->timestampTz('resolved_at')->nullable();
            $table->unique(['ecosystem', 'package', 'advisory_id']);
            $table->index(['resolved_at', 'status', 'severity']);
        });

        Schema::create('security_findings', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->string('ref', 16)->unique();
            $table->integer('ref_number')->unique();
            $table->string('pentest_label', 80);
            $table->string('title', 160);
            $table->string('area', 80);
            $table->string('severity', 10);
            $table->decimal('cvss', 3, 1)->nullable();
            $table->date('found_on');
            $table->string('report_ref', 120);
            $table->text('description');
            $table->char('owner_id', 26)->nullable();
            $table->date('due_on')->nullable();
            $table->string('status', 16);
            $table->string('retest_status', 12)->default('pending');
            $table->date('retest_on')->nullable();
            $table->string('retest_by', 120)->nullable();
            $table->string('linked_fix', 200)->nullable();
            $table->date('accepted_until')->nullable();
            $table->text('accepted_reason')->nullable();
            $table->integer('version')->default(1);
            $table->timestampsTz();
            $table->foreign('owner_id')->references('id')->on('users')->nullOnDelete();
            $table->index(['status', 'severity']);
        });

        Schema::create('security_finding_events', function (Blueprint $table) {
            $table->ulid('id')->primary();
            $table->foreignUlid('finding_id')->constrained('security_findings')->cascadeOnDelete();
            $table->string('kind', 10);
            $table->string('from', 200)->nullable();
            $table->string('to', 200)->nullable();
            $table->text('note')->nullable();
            $table->char('actor_id', 26)->nullable();
            $table->timestampTz('created_at');
            $table->foreign('actor_id')->references('id')->on('users')->nullOnDelete();
            $table->index(['finding_id', 'created_at']);
        });

        $db = DB::connection();
        if ($db->getDriverName() !== 'pgsql') {
            return;
        }
        $db->statement("ALTER TABLE dependency_audit_runs ADD CONSTRAINT dependency_audit_runs_result_check CHECK (result IN ('passed','failed'))");
        $db->statement("ALTER TABLE dependency_advisories ADD CONSTRAINT dependency_advisories_ecosystem_check CHECK (ecosystem IN ('composer','pnpm'))");
        $db->statement("ALTER TABLE dependency_advisories ADD CONSTRAINT dependency_advisories_severity_check CHECK (severity IN ('critical','high','moderate','low'))");
        $db->statement("ALTER TABLE dependency_advisories ADD CONSTRAINT dependency_advisories_status_check CHECK (status IN ('open','ignored'))");
        $db->statement("ALTER TABLE security_findings ADD CONSTRAINT security_findings_severity_check CHECK (severity IN ('critical','high','medium','low','info'))");
        $db->statement("ALTER TABLE security_findings ADD CONSTRAINT security_findings_status_check CHECK (status IN ('open','fixing','fixed','accepted_risk'))");
        $db->statement("ALTER TABLE security_findings ADD CONSTRAINT security_findings_retest_check CHECK (retest_status IN ('pending','passed','failed','not_needed'))");
        $db->statement('ALTER TABLE security_findings ADD CONSTRAINT security_findings_cvss_check CHECK (cvss IS NULL OR (cvss >= 0 AND cvss <= 10))');
        $db->statement("ALTER TABLE security_finding_events ADD CONSTRAINT security_finding_events_kind_check CHECK (kind IN ('status','owner','due','retest','note','imported'))");

        foreach (self::TABLES as $table) {
            $db->statement("REVOKE ALL ON public.{$table} FROM PUBLIC");
            if (RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
                $db->statement("REVOKE ALL ON public.{$table} FROM ".RlsPolicies::APP_ROLE);
            }
        }
        if (RlsPolicies::roleExists($db, RlsPolicies::ADMIN_ROLE)) {
            // History is append-only (P9D-25).
            $db->statement('REVOKE UPDATE, DELETE, TRUNCATE ON public.security_finding_events FROM '.RlsPolicies::ADMIN_ROLE);
            $db->statement('REVOKE TRUNCATE ON public.security_findings FROM '.RlsPolicies::ADMIN_ROLE);
        }
    }

    public function down(): void
    {
        foreach (array_reverse(self::TABLES) as $table) {
            Schema::dropIfExists($table);
        }
    }
};
