<?php

namespace Tests\Feature\Tenancy\Rls;

use App\Domain\Tenancy\Middleware\ResetDatabaseTenant;
use Illuminate\Contracts\Http\Kernel;
use PHPUnit\Framework\Attributes\Group;
use Symfony\Component\Finder\Finder;
use Tests\TestCase;

/**
 * S20 arch tests (PHASE-5B-CONTRACT §2.4): every RLS bypass is greppable and lives in an allowlisted place.
 * Runs everywhere (sqlite too): it reads source files, not the database.
 */
#[Group('tenancy')]
#[Group('security')]
class RlsBypassArchTest extends TestCase
{
    /** withoutTenancy() / the admin connection: console code, seeders and the Tenancy domain only. */
    private const ALLOWED = [
        '#^app/Console/#',
        '#^app/Domain/[A-Za-z]+/Console/#',
        '#^app/Domain/Tenancy/#',
        '#^app/Domain/Admin/#', // PHASE-8-1 P8-6: the admin API reads on pgsql_admin
        // PHASE-8-9B §3: platform SMS tables (providers, types, templates, broadcasts) are written — and the broadcast
        // tables only ever read — on the platform connection; platform SMS rows have tenant_id NULL.
        '#^app/Domain/Sms/(Providers|Routing|Platform|Broadcasts)/#',
        '#^database/seeders/#',
        // PHASE-8-8E §11.2 step 3: inbound email routing before any tenant is known (RLS off: the explicit opt-out;
        // RLS on: the definer function sp_inbox_route).
        '#^app/Domain/Inbox/Support/InboundRouter\.php$#',
        // PHASE-8-9C §3: help tables are platform content; staff writes and the feedback counters run on the platform
        // connection (HelpDb). The support queue and its staff jobs read across tenants (SupportQueue, S256).
        '#^app/Domain/Help/#',
        '#^app/Domain/Support/Admin/#',
        // PHASE-9A §11: incidents, incident updates and health samples are platform tables with no app-role grant (read
        // and written on the platform connection, ObservabilityDb); merchants_connected counts across tenants (P9A-29).
        '#^app/Domain/Observability/#',
        // PHASE-9B §7 / §12.3: backup runs, restore drills and status snapshots are platform tables, read through BackupsDb
        // only (its console commands are covered by the Console pattern above).
        '#^app/Domain/Backups/BackupsDb\.php$#',
        // S374: the "is this production?" check may use the platform role's login, for one pg_locks read (no table data).
        '#^app/Domain/Backups/Restore/RestoreConnection\.php$#',
        // PHASE-9D §2.5: csp_violation_counts is a platform table with no app-role grant; flush / prune (scheduler only)
        // write it on the platform connection. The request path (intake) only touches Redis.
        '#^app/Domain/Security/Csp/CspCounter\.php$#',
        // PHASE-9D §4 / §3 (9d-B): the audit chain tables, dependency audit and findings register are platform tables with
        // no app-role grant; the sealer / anchor / verifier read audit_logs across tenants (integrity check). SecurityDb only.
        '#^app/Domain/Security/SecurityDb\.php$#',
    ];

    public function test_without_tenancy_and_the_admin_connection_are_used_only_in_allowlisted_places(): void
    {
        $offenders = [];
        $finder = (new Finder)->files()->name('*.php')->in([base_path('app'), base_path('database'), base_path('routes')]);

        foreach ($finder as $file) {
            $path = str_replace(base_path().'/', '', $file->getRealPath());
            $code = $file->getContents();
            $uses = preg_match('/withoutTenancy\s*\(|pgsql_admin|tenancy\.admin_connection|PlatformDb::|withoutGlobalScope\(\s*TenantScope/', $code) === 1;

            if ($uses && ! $this->allowed($path)) {
                $offenders[] = $path;
            }
        }

        $this->assertSame([], $offenders, 'RLS bypass outside the allowlist: use PreTenantLookup (request paths) or move it to console code');
    }

    public function test_the_session_reset_runs_first_for_every_request(): void
    {
        $global = $this->app->make(Kernel::class)->getGlobalMiddleware();

        $this->assertSame(ResetDatabaseTenant::class, $global[0] ?? null);
    }

    private function allowed(string $path): bool
    {
        foreach (self::ALLOWED as $pattern) {
            if (preg_match($pattern, $path) === 1) {
                return true;
            }
        }

        return false;
    }
}
