<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\Console\SecurityFakeCommand;
use Illuminate\Foundation\Testing\RefreshDatabase;
use PHPUnit\Framework\Attributes\Group;
use Tests\TestCase;

/** PHASE-9D §5.3 `security:fake`: refused in production; clean / findings / broken scenarios; --clear. */
#[Group('findings')]
#[Group('security')]
class SecurityFakeTest extends TestCase
{
    use RefreshDatabase;

    public function test_refused_in_production(): void
    {
        $this->app['env'] = 'production';
        $this->artisan('security:fake', ['--scenario' => 'findings'])->expectsOutput('security:fake is not allowed in production.')->assertFailed();
        $this->artisan('security:fake', ['--clear' => true])->assertFailed();
        $this->assertSame(0, $this->platformTable('dependency_audit_runs')->count());
    }

    public function test_unknown_scenario(): void
    {
        $this->artisan('security:fake', ['--scenario' => 'chaos'])->assertFailed();
    }

    public function test_clean_scenario(): void
    {
        $this->artisan('security:fake', ['--scenario' => 'clean'])->assertSuccessful();
        $this->assertSame(1, $this->platformTable('dependency_audit_runs')->where('source_run_id', 'like', 'fake-%')->count());
        $this->assertSame(4, $this->platformTable('dependency_advisories')->count());
        $this->assertSame(1, $this->platformTable('dependency_advisories')->where('status', 'ignored')->count());
        $this->assertGreaterThan(0, $this->platformTable('csp_violation_counts')->where('blocked', 'extension')->count());
        $this->assertSame(3, $this->platformTable('csp_violation_counts')->distinct()->count('app'));
        $this->assertSame(0, $this->platformTable('security_findings')->count());
        $this->assertSame('passed', $this->platformTable('audit_chain_verifications')->value('status'));
        $this->assertSame('intact', app(AuditChainStatus::class)->summary()['status']);
    }

    public function test_findings_scenario_and_rerun_replaces(): void
    {
        $this->artisan('security:fake', ['--scenario' => 'findings'])->assertSuccessful();
        $this->artisan('security:fake', ['--scenario' => 'findings'])->assertSuccessful();
        $this->assertSame(6, $this->platformTable('security_findings')->where('pentest_label', SecurityFakeCommand::PENTEST_LABEL)->count());
        $this->assertSame(['accepted_risk', 'fixed', 'fixing', 'open'], $this->platformTable('security_findings')->distinct()->orderBy('status')->pluck('status')->all());
        $this->assertGreaterThan(6, $this->platformTable('security_finding_events')->count());
        // RLS mode: storeplix_admin has no DELETE on audit_chain_verifications (evidence), so the rerun cannot replace it.
        $this->rlsActive()
            ? $this->assertGreaterThanOrEqual(1, $this->platformTable('audit_chain_verifications')->count())
            : $this->assertSame(1, $this->platformTable('audit_chain_verifications')->count());
    }

    public function test_broken_scenario_names_a_real_sealed_row(): void
    {
        $this->artisan('security:fake', ['--scenario' => 'broken'])->assertSuccessful();
        $run = $this->platformTable('audit_chain_verifications')->first();
        $this->assertSame('failed', $run->status);
        $breaks = json_decode((string) $run->breaks, true);
        $this->assertCount(1, $breaks);
        $this->assertSame(['chain_key', 'seq', 'entry_id', 'action', 'occurred_at', 'reason', 'stored_hash', 'recomputed_hash', 'prev_hash'], array_keys($breaks[0]));
        $row = $this->platformTable('audit_logs')->where('id', $breaks[0]['entry_id'])->first();
        $this->assertNotNull($row);
        $this->assertNotNull($row->row_hash);
        $this->assertSame(trim((string) $row->row_hash), $breaks[0]['stored_hash']);
        $summary = app(AuditChainStatus::class)->summary();
        $this->assertSame('broken', $summary['status']);
        $this->assertSame($breaks[0]['entry_id'], $summary['broken_at']['entry_id']);
    }

    public function test_clear(): void
    {
        $this->artisan('security:fake', ['--scenario' => 'broken'])->assertSuccessful();
        $this->artisan('security:fake', ['--clear' => true])->expectsOutput('Fake security data removed.')->assertSuccessful();
        $tables = ['dependency_audit_runs', 'dependency_advisories', 'csp_violation_counts', 'security_findings', 'security_finding_events'];
        if (! $this->rlsActive()) {
            $tables[] = 'audit_chain_verifications'; // RLS mode: no DELETE for storeplix_admin (the command warns and skips it)
        }
        foreach ($tables as $table) {
            $this->assertSame(0, $this->platformTable($table)->count(), $table);
        }
    }
}
