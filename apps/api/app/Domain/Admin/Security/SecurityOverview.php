<?php

declare(strict_types=1);

namespace App\Domain\Admin\Security;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\Findings\FindingPresenter;
use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Cache;

/**
 * PHASE-9D §5.1 `GET /admin/security` → SecurityOverview (openapi 1.30.0), cached 15 s. Counts only: no finding titles
 * (every staff role reads this; finding rows need `manage_incidents`).
 */
final class SecurityOverview
{
    public const CACHE_KEY = 'sp:admin-security:overview';

    public const RUNBOOK = 'docs/deployment/SECURITY-INCIDENT.md';

    public const SEVERITIES = ['critical', 'high', 'moderate', 'low'];

    public const FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];

    public static function forget(): void
    {
        Cache::forget(self::CACHE_KEY);
    }

    /** @return array<string, mixed> */
    public function get(): array
    {
        return Cache::remember(self::CACHE_KEY, 15, fn () => $this->build());
    }

    /** @return array<string, mixed> */
    public function build(): array
    {
        $db = SecurityDb::connection();
        $pentestHigh = $db->table('security_findings')->whereIn('status', ['open', 'fixing'])->whereIn('severity', ['critical', 'high'])->count();
        $depHigh = $db->table('dependency_advisories')->whereNull('resolved_at')->where('status', 'open')->where('dev_only', false)
            ->whereIn('severity', ['critical', 'high'])->count();

        return [
            'open_high' => ['total' => $pentestHigh + $depHigh, 'pentest' => $pentestHigh, 'dependency' => $depHigh],
            'dependency_audit' => $this->dependencyAudit(),
            'csp' => $this->csp(),
            'pentest' => $this->pentest(),
            'audit_chain' => app(AuditChainStatus::class)->summary(),
            'runbook_path' => self::RUNBOOK,
        ];
    }

    /** @return array<string, mixed> DependencyAuditSummary */
    private function dependencyAudit(): array
    {
        $run = SecurityDb::connection()->table('dependency_audit_runs')->orderByDesc('finished_at')->orderByDesc('id')->first();
        $empty = array_fill_keys(self::SEVERITIES, 0);
        $policy = [
            'fail_on_prod' => ['critical', 'high'], 'fail_on_dev' => ['critical'], 'exception_max_days' => 30,
            'exceptions_file' => '.github/security/audit-exceptions.yml',
        ];
        if ($run === null) {
            return ['configured' => false, 'last_run_at' => null, 'commit_sha' => null, 'stale' => false, 'result' => null,
                'counts' => $empty, 'ecosystems' => [], 'ignored_count' => 0, 'next_ignore_expiry' => null, 'policy' => $policy];
        }
        $finished = CarbonImmutable::parse((string) $run->finished_at, 'UTC');
        $counts = array_merge($empty, array_intersect_key((array) json_decode((string) $run->counts, true), $empty));
        $ecosystems = [];
        foreach ((array) json_decode((string) $run->ecosystems, true) as $eco) {
            if (! is_array($eco)) {
                continue;
            }
            $ecosystems[] = [
                'key' => (string) ($eco['key'] ?? ''),
                'packages' => (int) ($eco['packages'] ?? 0),
                'counts' => array_map('intval', array_merge($empty, array_intersect_key((array) ($eco['counts'] ?? []), $empty))),
                'result' => ($eco['result'] ?? 'failed') === 'passed' ? 'passed' : 'failed',
                'duration_seconds' => isset($eco['duration_seconds']) ? (int) $eco['duration_seconds'] : null,
            ];
        }

        return [
            'configured' => true,
            'last_run_at' => AdminPresenter::ts($finished),
            'commit_sha' => (string) $run->commit_sha,
            'stale' => $finished->lt(CarbonImmutable::now()->subHours((int) config('security.dependency_audit.stale_hours', 36))),
            'result' => (string) $run->result,
            'counts' => array_map('intval', $counts),
            'ecosystems' => $ecosystems,
            'ignored_count' => (int) $run->ignored_count,
            'next_ignore_expiry' => FindingPresenter::date($run->next_ignore_expiry),
            'policy' => $policy,
        ];
    }

    /** @return array<string, mixed> */
    private function csp(): array
    {
        $since = CarbonImmutable::now()->subHours(24)->startOfHour();
        $rows = SecurityDb::connection()->table('csp_violation_counts')->where('hour_start', '>=', $since)
            ->selectRaw('app, directive, sum(case when blocked = ? then count else 0 end) as ext, sum(count) as total', ['extension'])
            ->groupBy('app', 'directive')->get();
        $total = (int) $rows->sum('total');
        $ext = (int) $rows->sum('ext');

        return [
            'modes' => [
                'storefront' => (string) config('security.csp.modes.storefront', 'report-only'),
                'merchant' => (string) config('security.csp.modes.merchant', 'enforce'),
                'admin' => (string) config('security.csp.modes.admin', 'enforce'),
            ],
            'sample_rate' => [
                'storefront' => (float) config('security.csp.sample_rate.storefront', 0.1),
                'merchant' => (float) config('security.csp.sample_rate.merchant', 1.0),
                'admin' => (float) config('security.csp.sample_rate.admin', 1.0),
            ],
            'reports_24h' => $total,
            'directives_24h' => $rows->pluck('directive')->unique()->count(),
            'apps_24h' => $rows->pluck('app')->unique()->count(),
            'extension_share' => $total > 0 ? round($ext / $total, 4) : 0,
        ];
    }

    /** @return array<string, mixed> */
    private function pentest(): array
    {
        $db = SecurityDb::connection();
        $latest = $db->table('security_findings')->orderByDesc('found_on')->orderByDesc('ref_number')->value('pentest_label');
        $open = array_fill_keys(self::FINDING_SEVERITIES, 0);
        foreach ($db->table('security_findings')->whereIn('status', ['open', 'fixing'])->selectRaw('severity, count(*) as n')->groupBy('severity')->get() as $r) {
            $open[(string) $r->severity] = (int) $r->n;
        }
        if ($latest === null) {
            return ['label' => null, 'fixed' => 0, 'total' => 0, 'open_by_severity' => $open, 'retest_on' => null];
        }
        $q = fn () => $db->table('security_findings')->where('pentest_label', $latest);

        return [
            'label' => (string) $latest,
            'fixed' => $q()->where('status', 'fixed')->count(),
            'total' => $q()->count(),
            'open_by_severity' => $open,
            'retest_on' => FindingPresenter::date($q()->max('retest_on')),
        ];
    }
}
