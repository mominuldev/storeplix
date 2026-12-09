<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Admin\Security\SecurityOverview;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\AuditChain\AuditSealer;
use App\Domain\Security\AuditChain\AuditVerifications;
use App\Domain\Security\Dependencies\DependencyAuditReport;
use App\Domain\Security\Dependencies\DependencyAuditStore;
use App\Domain\Security\Findings\Models\SecurityFinding;
use App\Domain\Security\SecurityDb;
use App\Domain\Tenancy\Support\AuditLogger;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;
use Illuminate\Database\QueryException;
use Illuminate\Support\Str;

/**
 * PHASE-9D §5.3 `security:fake {--scenario=clean|findings|broken} {--clear}` — dev and Playwright only (refused in
 * production). Seeds the Security page without GitHub, a pentest or tampering:
 *  - every scenario: a dependency audit run (`fake-…` run id) with advisories (one ignored by an exception), 30 days of
 *    CSP groups (incl. extension noise) and a chain verification;
 *  - clean: no findings, verification passed;
 *  - findings: six findings of the fake pentest with history (open, fixing, fixed + retest, accepted risk), passed;
 *  - broken: the same findings, and a FAILED verification whose one break names a real sealed audit row
 *    (`security.fake_event` rows are written and sealed first; nothing is tampered with).
 * `--clear` / a new scenario first removes: fake runs (`fake-` prefix) and every advisory, every CSP group row (dev
 * data), findings of the fake pentest label, and every verification (with RLS on the admin role may lack DELETE on some
 * tables: warned, then skipped).
 */
class SecurityFakeCommand extends Command
{
    public const SCENARIOS = ['clean', 'findings', 'broken'];

    public const PENTEST_LABEL = 'Pentest Jan 2027 (fake)';

    protected $signature = 'security:fake {--scenario=clean : clean|findings|broken} {--clear : remove the fake rows}';

    protected $description = 'Seed dependency audit, advisories, CSP groups, findings and a chain verification for demos (never in production)';

    public function handle(): int
    {
        if ($this->laravel->environment('production')) {
            $this->error('security:fake is not allowed in production.');

            return self::FAILURE;
        }
        if ($this->option('clear')) {
            $this->wipe();
            $this->refresh();
            $this->info('Fake security data removed.');

            return self::SUCCESS;
        }
        $scenario = (string) $this->option('scenario');
        if (! in_array($scenario, self::SCENARIOS, true)) {
            $this->error('--scenario must be one of: '.implode(', ', self::SCENARIOS));

            return self::FAILURE;
        }
        $now = CarbonImmutable::now()->startOfMinute();
        $this->wipe();
        $this->dependencyAudit($now);
        $csp = $this->csp($now);
        $findings = $scenario === 'clean' ? 0 : $this->findings($now);
        $this->verification($scenario, $now);
        $this->refresh();
        $this->info("Scenario \"{$scenario}\": 1 dependency audit, {$csp} CSP group rows, {$findings} findings and 1 verification written.");

        return self::SUCCESS;
    }

    private function refresh(): void
    {
        SecurityOverview::forget();
        AuditChainStatus::forgetFacts();
    }

    private function wipe(): void
    {
        $db = SecurityDb::connection();
        $steps = [
            'dependency_audit_runs' => fn () => $db->table('dependency_audit_runs')->where('source_run_id', 'like', 'fake-%')->delete(),
            'dependency_advisories' => fn () => $db->table('dependency_advisories')->delete(),
            'csp_violation_counts' => fn () => $db->table('csp_violation_counts')->delete(),
            'security_findings' => fn () => $db->table('security_findings')->where('pentest_label', self::PENTEST_LABEL)->delete(),
            'audit_chain_verifications' => fn () => $db->table('audit_chain_verifications')->delete(),
        ];
        foreach ($steps as $table => $step) {
            try {
                $db->transaction(fn () => $step());
            } catch (QueryException $e) {
                if (($e->errorInfo[0] ?? null) !== '42501') {
                    throw $e;
                }
                $this->warn("No permission to delete from {$table} on this connection: skipped.");
            }
        }
    }

    private function dependencyAudit(CarbonImmutable $now): void
    {
        $adv = fn (string $id, string $package, string $title, string $severity, string $installed, ?string $fixed, bool $dev, array $apps) => [
            'advisory_id' => $id, 'package' => $package, 'title' => $title, 'severity' => $severity, 'installed_version' => $installed,
            'fixed_version' => $fixed, 'dev_only' => $dev, 'apps' => $apps,
        ];
        $report = [
            'schema' => DependencyAuditReport::SCHEMA,
            'run_id' => 'fake-'.$now->format('YmdHi'),
            'commit_sha' => substr(hash('sha256', 'fake'.$now->getTimestamp()), 0, 40),
            'started_at' => $now->subHours(3)->subMinutes(4)->toIso8601ZuluString(),
            'finished_at' => $now->subHours(3)->toIso8601ZuluString(),
            'ecosystems' => [
                ['key' => 'composer', 'packages' => 128, 'result' => 'passed', 'duration_seconds' => 21, 'advisories' => [
                    $adv('PKSA-fake-2xk9-41qp', 'league/commonmark', 'Quadratic complexity when parsing nested emphasis', 'moderate', '2.6.1', null, false, ['api']),
                ]],
                ['key' => 'pnpm', 'packages' => 1043, 'result' => 'failed', 'duration_seconds' => 38, 'advisories' => [
                    $adv('GHSA-fake-7f3q-m2vx', 'undici', 'Unbounded decompression chain in fetch responses', 'high', '6.21.1', '6.21.2', false, ['storefront']),
                    $adv('GHSA-fake-c8w4-3p9r', 'esbuild', 'Dev server answers cross-origin requests', 'moderate', '0.24.0', '0.25.0', true, ['merchant-dashboard', 'super-admin']),
                    $adv('GHSA-fake-h4j5-q6rt', 'cookie', 'Cookie name accepts out-of-bounds characters', 'low', '0.6.0', '0.7.0', false, ['storefront']),
                ]],
            ],
            'exceptions' => [
                ['advisory_id' => 'GHSA-fake-c8w4-3p9r', 'package' => 'esbuild', 'reason' => 'Dev server only; never runs in production builds', 'owner' => 'platform', 'expires_on' => $now->addDays(18)->toDateString()],
            ],
        ];
        app(DependencyAuditStore::class)->store(DependencyAuditReport::parse((string) json_encode($report)), $now);
    }

    private function csp(CarbonImmutable $now): int
    {
        $groups = [
            // app, disposition, directive, blocked, page, per hour
            ['storefront', 'report', 'script-src-elem', 'extension', '/', 14],
            ['storefront', 'report', 'script-src-elem', 'extension', '/products/[slug]', 9],
            ['storefront', 'report', 'img-src', 'https://cdn.example-merchant.com', '/products/[slug]', 4],
            ['storefront', 'report', 'img-src', 'https://i.imgur.com', '/c/[slug]', 2],
            ['admin', 'enforce', 'script-src', 'inline', '/security', 1],
            ['merchant', 'enforce', 'connect-src', 'https://api.unknown-analytics.io', '/orders/:orderId', 1],
            ['merchant', 'enforce', 'font-src', 'extension', '/', 3],
        ];
        $rows = [];
        for ($h = 0; $h < 30 * 24; $h += ($h < 48 ? 1 : 7)) {
            $hour = $now->utc()->startOfHour()->subHours($h);
            foreach ($groups as $i => [$app, $disposition, $directive, $blocked, $page, $n]) {
                if ($i === 4 && $h > 30) {
                    continue; // the inline admin violation is recent only
                }
                $rows[] = ['id' => strtolower((string) Str::ulid()), 'hour_start' => $hour, 'app' => $app, 'disposition' => $disposition,
                    'directive' => $directive, 'blocked' => $blocked, 'page' => $page, 'count' => $n + ($h % 5), 'updated_at' => $hour->addMinutes(55)->min($now)];
            }
        }
        foreach (array_chunk($rows, 200) as $chunk) {
            SecurityDb::connection()->table('csp_violation_counts')->insert($chunk);
        }

        return count($rows);
    }

    private function findings(CarbonImmutable $now): int
    {
        $db = SecurityDb::connection();
        $found = $now->subDays(12)->toDateString();
        $start = (int) $db->table('security_findings')->max('ref_number') + 1;
        $items = [
            ['IDOR on order export download allows another shop\'s file', 'Merchant API', 'critical', 9.1, 'fixing', 'pending', null],
            ['Session cookie missing SameSite on the admin host', 'Super admin', 'high', 7.4, 'open', 'pending', null],
            ['Verbose error leaks stack frames on 500 for webhooks', 'Webhooks', 'medium', 5.3, 'fixed', 'passed', $now->subDays(2)->toDateString()],
            ['Rate limit missing on the storefront OTP resend', 'Storefront', 'medium', 5.0, 'open', 'pending', null],
            ['Clickjacking on the legacy receipt page', 'Storefront', 'low', 3.1, 'accepted_risk', 'not_needed', null],
            ['Server banner reveals nginx minor version', 'Infrastructure', 'info', null, 'open', 'pending', null],
        ];
        foreach ($items as $i => [$title, $area, $severity, $cvss, $status, $retest, $retestOn]) {
            $number = $start + $i;
            $sla = SecurityFinding::SLA_DAYS[$severity];
            $id = strtolower((string) Str::ulid());
            $db->table('security_findings')->insert([
                'id' => $id, 'ref' => 'PT-'.$number, 'ref_number' => $number, 'pentest_label' => self::PENTEST_LABEL,
                'title' => $title, 'area' => $area, 'severity' => $severity, 'cvss' => $cvss, 'found_on' => $found,
                'report_ref' => 'report §4.'.($i + 1), 'description' => 'Fake finding for demos (security:fake). Steps and impact are in the vendor report.',
                'owner_id' => null, 'due_on' => $sla !== null ? CarbonImmutable::parse($found)->addDays($sla)->toDateString() : null,
                'status' => $status, 'retest_status' => $retest, 'retest_on' => $retestOn, 'retest_by' => $retestOn !== null ? 'Vendor retest team' : null,
                'linked_fix' => $status === 'fixed' ? 'PR #1234' : null,
                'accepted_until' => $status === 'accepted_risk' ? $now->addDays(60)->toDateString() : null,
                'accepted_reason' => $status === 'accepted_risk' ? 'Legacy page is removed in the next release; no session data on it.' : null,
                'version' => $status === 'open' ? 1 : 2, 'created_at' => $now->subDays(12), 'updated_at' => $now->subDays(1),
            ]);
            $events = [['imported', null, self::PENTEST_LABEL, null, $now->subDays(12)]];
            if ($status !== 'open') {
                $events[] = ['status', 'open', $status, null, $now->subDays(1)];
                $events[] = ['note', null, null, 'Fake history entry written by security:fake.', $now->subDays(1)];
            }
            foreach ($events as [$kind, $from, $to, $note, $at]) {
                $db->table('security_finding_events')->insert(['id' => strtolower((string) Str::ulid()), 'finding_id' => $id, 'kind' => $kind,
                    'from' => $from, 'to' => $to, 'note' => $note, 'actor_id' => null, 'created_at' => $at]);
            }
        }

        return count($items);
    }

    private function verification(string $scenario, CarbonImmutable $now): void
    {
        $breaks = null;
        if ($scenario === 'broken') {
            $logger = app(AuditLogger::class);
            for ($i = 0; $i < 3; $i++) {
                $logger->log('security.fake_event', null, ['n' => $i], tenantId: false, system: true, connection: SecurityDb::name());
            }
            app(AuditSealer::class)->run();
            $row = SecurityDb::connection()->table('audit_logs')->where('action', 'security.fake_event')->whereNotNull('row_hash')
                ->orderByDesc('chain_seq')->first();
            if ($row !== null) {
                $breaks = [[
                    'chain_key' => (string) $row->chain_key, 'seq' => (int) $row->chain_seq, 'entry_id' => (string) $row->id,
                    'action' => (string) $row->action, 'occurred_at' => CarbonImmutable::parse((string) $row->created_at, 'UTC')->toIso8601ZuluString(),
                    'reason' => 'hash_mismatch', 'stored_hash' => trim((string) $row->row_hash),
                    'recomputed_hash' => hash('sha256', 'security:fake '.$row->id), 'prev_hash' => trim((string) $row->prev_hash),
                ]];
            }
        }
        $total = (int) SecurityDb::connection()->table('audit_logs')->whereNotNull('row_hash')->count();
        SecurityDb::connection()->table('audit_chain_verifications')->insert([
            'id' => strtolower((string) Str::ulid()), 'number' => AuditVerifications::nextNumber(), 'scope' => 'full', 'tenant_id' => null,
            'status' => $breaks !== null ? 'failed' : 'passed', 'triggered_by_type' => 'schedule', 'triggered_by_id' => null,
            'rows_total' => $total, 'rows_checked' => $total, 'chains_checked' => (int) SecurityDb::connection()->table('audit_chain_heads')->count(),
            'legacy_rows_skipped' => 0, 'breaks' => $breaks !== null ? json_encode($breaks) : json_encode([]), 'error_code' => null,
            'queued_at' => $now->subMinutes(6), 'started_at' => $now->subMinutes(6), 'finished_at' => $now->subMinutes(2), 'progress_at' => $now->subMinutes(2),
        ]);
    }
}
