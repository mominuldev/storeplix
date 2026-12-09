<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Admin\Security\SecurityOverview;
use App\Domain\Identity\Models\User;
use App\Domain\Identity\Support\SessionSurface;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9D §5.1 Security page reads: exact SecurityOverview keys, view_system_health reads for every role, findings for
 * SA + SU only, merchant / impersonation / guest denied, advisory ordering, CSP grouping + classification + no URLs.
 */
#[Group('findings')]
#[Group('security')]
class AdminSecurityTest extends TestCase
{
    use PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['admin.ip_allowlist' => []]);
        SecurityOverview::forget();
    }

    private function staffGet(User $user, string $uri): TestResponse
    {
        return $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson($uri);
    }

    private function csp(string $app, string $disposition, string $directive, string $blocked, string $page, int $count, int $hoursAgo = 1): void
    {
        $hour = CarbonImmutable::now()->utc()->startOfHour()->subHours($hoursAgo);
        $this->platformTable('csp_violation_counts')->insert(['id' => strtolower((string) Str::ulid()), 'hour_start' => $hour, 'app' => $app,
            'disposition' => $disposition, 'directive' => $directive, 'blocked' => $blocked, 'page' => $page, 'count' => $count, 'updated_at' => $hour->addMinutes(30)]);
    }

    private function advisory(string $id, string $severity, string $status = 'open', ?string $resolved = null, int $daysAgo = 1, bool $dev = false): void
    {
        $this->platformTable('dependency_advisories')->insert(['id' => strtolower((string) Str::ulid()), 'ecosystem' => 'pnpm', 'package' => 'pkg-'.$id,
            'advisory_id' => $id, 'title' => 'T '.$id, 'severity' => $severity, 'installed_version' => '1.0.0', 'fixed_version' => null,
            'dev_only' => $dev, 'apps' => json_encode(['storefront']), 'status' => $status, 'ignored_until' => $status === 'ignored' ? '2027-01-01' : null,
            'ignore_reason' => null, 'linked_pr' => null, 'first_seen_at' => CarbonImmutable::now()->subDays($daysAgo), 'last_seen_at' => CarbonImmutable::now(),
            'resolved_at' => $resolved]);
    }

    public function test_role_matrix_merchant_impersonation_and_guest(): void
    {
        $reads = ['/api/v1/admin/security', '/api/v1/admin/security/advisories', '/api/v1/admin/security/csp-violations'];
        foreach (PlatformRole::cases() as $role) {
            $user = $this->staffUser($role);
            foreach ($reads as $uri) {
                $this->staffGet($user, $uri)->assertOk()->assertHeader('Cache-Control', 'no-store, private');
            }
            $findings = $this->staffGet($user, '/api/v1/admin/security/findings');
            in_array($role, [PlatformRole::SuperAdmin, PlatformRole::Support], true) ? $findings->assertOk() : $findings->assertForbidden();
        }
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        foreach ([[User::factory()->create(), SessionSurface::MERCHANT], [$sa, SessionSurface::MERCHANT], [$sa, SessionSurface::IMPERSONATION]] as [$user, $surface]) {
            foreach ([...$reads, '/api/v1/admin/security/findings'] as $uri) {
                $this->asAdminSurface($surface)->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson($uri)->assertForbidden();
            }
        }
        [$merchant, $tenant] = $this->merchant();
        $this->flushHeaders()->withHeaders($this->tenantHeaders($merchant, $tenant))->getJson('/api/v1/admin/security')->assertForbidden();
        $this->flushSession();
        $this->app['auth']->forgetGuards();
        foreach ($reads as $uri) {
            $this->flushHeaders()->withHeaders(['Referer' => self::ADMIN_ORIGIN.'/'])->getJson($uri)->assertUnauthorized();
        }
    }

    public function test_overview_exact_keys(): void
    {
        $this->artisan('security:fake', ['--scenario' => 'findings'])->assertSuccessful();
        $data = $this->staffGet($this->staffUser(PlatformRole::ReadOnly), '/api/v1/admin/security')->assertOk()->json('data');
        $this->assertSame(['open_high', 'dependency_audit', 'csp', 'pentest', 'audit_chain', 'runbook_path'], array_keys($data));
        $this->assertSame(['total', 'pentest', 'dependency'], array_keys($data['open_high']));
        $this->assertSame(['configured', 'last_run_at', 'commit_sha', 'stale', 'result', 'counts', 'ecosystems', 'ignored_count', 'next_ignore_expiry', 'policy'], array_keys($data['dependency_audit']));
        $this->assertSame(['key', 'packages', 'counts', 'result', 'duration_seconds'], array_keys($data['dependency_audit']['ecosystems'][0]));
        $this->assertSame(['fail_on_prod', 'fail_on_dev', 'exception_max_days', 'exceptions_file'], array_keys($data['dependency_audit']['policy']));
        $this->assertSame(['modes', 'sample_rate', 'reports_24h', 'directives_24h', 'apps_24h', 'extension_share'], array_keys($data['csp']));
        $this->assertSame(['label', 'fixed', 'total', 'open_by_severity', 'retest_on'], array_keys($data['pentest']));
        $this->assertSame(['critical', 'high', 'medium', 'low', 'info'], array_keys($data['pentest']['open_by_severity']));
        $this->assertSame('docs/deployment/SECURITY-INCIDENT.md', $data['runbook_path']);
        $this->assertSame('intact', $data['audit_chain']['status']);
        // fake: critical (fixing) + high (open) findings; undici high prod advisory
        $this->assertSame(['total' => 3, 'pentest' => 2, 'dependency' => 1], $data['open_high']);
        $this->assertSame(1, $data['dependency_audit']['ignored_count']);
        $this->assertFalse($data['dependency_audit']['stale']);
        $this->assertSame(6, $data['pentest']['total']);
        $this->assertSame(1, $data['pentest']['fixed']);
        $this->assertGreaterThan(0, $data['csp']['reports_24h']);
        $this->assertGreaterThan(0, $data['csp']['extension_share']);
        // no finding titles for every role
        $this->assertStringNotContainsString('IDOR', (string) json_encode($data));

        $this->travel(37)->hours();
        SecurityOverview::forget();
        $this->assertTrue($this->staffGet($this->staffUser(PlatformRole::ReadOnly), '/api/v1/admin/security')->json('data.dependency_audit.stale'));
    }

    public function test_overview_without_any_data(): void
    {
        $data = $this->staffGet($this->staffUser(PlatformRole::ReadOnly), '/api/v1/admin/security')->assertOk()->json('data');
        $this->assertFalse($data['dependency_audit']['configured']);
        $this->assertNull($data['pentest']['label']);
        $this->assertSame(0, $data['open_high']['total']);
        $this->assertSame(0, $data['csp']['reports_24h']);
    }

    public function test_advisories_order_filters_and_cursor(): void
    {
        $this->advisory('A-low', 'low');
        $this->advisory('A-resolved', 'critical', resolved: (string) CarbonImmutable::now());
        $this->advisory('A-mod', 'moderate', daysAgo: 5);
        $this->advisory('A-ign', 'critical', 'ignored');
        $this->advisory('A-high-new', 'high', daysAgo: 1);
        $this->advisory('A-high-old', 'high', daysAgo: 9);
        $user = $this->staffUser(PlatformRole::Billing);
        $res = $this->staffGet($user, '/api/v1/admin/security/advisories')->assertOk();
        $this->assertSame(['A-high-old', 'A-high-new', 'A-mod', 'A-ign'], array_column($res->json('data'), 'advisory_id'));
        $this->assertSame(['id', 'ecosystem', 'package', 'apps', 'dev_only', 'advisory_id', 'title', 'severity', 'installed_version', 'fixed_version',
            'first_seen_at', 'status', 'ignored_until', 'ignore_reason', 'linked_pr'], array_keys($res->json('data.0')));
        $page = $this->staffGet($user, '/api/v1/admin/security/advisories?per_page=3')->assertOk();
        $this->assertCount(3, $page->json('data'));
        $this->assertSame(['A-ign'], array_column($this->staffGet($user, '/api/v1/admin/security/advisories?per_page=3&cursor='.$page->json('meta.next_cursor'))->json('data'), 'advisory_id'));
        $this->assertSame(['A-ign'], array_column($this->staffGet($user, '/api/v1/admin/security/advisories?filter[status]=ignored')->json('data'), 'advisory_id'));
        $this->assertSame(['A-mod'], array_column($this->staffGet($user, '/api/v1/admin/security/advisories?filter[severity]=moderate')->json('data'), 'advisory_id'));
        $this->staffGet($user, '/api/v1/admin/security/advisories?per_page=101')->assertStatus(422);
    }

    public function test_csp_grouping_classification_filters_and_no_urls(): void
    {
        $this->csp('storefront', 'report', 'img-src', 'https://cdn.example.com', '/products/[slug]', 5);
        $this->csp('storefront', 'report', 'img-src', 'https://cdn.example.com', '/c/[slug]', 3, 2);
        $this->csp('storefront', 'report', 'img-src', 'extension', '/', 40);
        $this->csp('storefront', 'report', 'img-src', 'https://i.imgur.com', '/', 1);
        $this->csp('storefront', 'report', 'img-src', 'https://x.example.org', '/', 1);
        $this->csp('admin', 'enforce', 'script-src', 'inline', '/security', 2);
        $this->csp('merchant', 'enforce', 'connect-src', 'https://old.example.com', '/', 9, 24 * 3); // outside 24h
        $user = $this->staffUser(PlatformRole::ReadOnly);

        $data = $this->staffGet($user, '/api/v1/admin/security/csp-violations')->assertOk()->json('data');
        $this->assertCount(2, $data);
        $img = $data[0];
        $this->assertSame(['directive', 'app', 'disposition', 'reports', 'pages', 'last_seen_at', 'classification', 'top_blocked_origins'], array_keys($img));
        $this->assertSame(['img-src', 'storefront', 'report', 50, 3], [$img['directive'], $img['app'], $img['disposition'], $img['reports'], $img['pages']]);
        $this->assertSame('content', $img['classification'], 'most severe of extension + content');
        $this->assertCount(3, $img['top_blocked_origins']);
        $this->assertSame(['origin' => 'extension', 'count' => 40], $img['top_blocked_origins'][0]);
        $this->assertSame(['origin' => 'https://cdn.example.com', 'count' => 8], $img['top_blocked_origins'][1]);
        $this->assertSame('investigate', $data[1]['classification']);
        $this->assertStringNotContainsString('"url"', (string) json_encode($data));
        $this->assertStringNotContainsString('document_uri', (string) json_encode($data));

        $this->assertSame(['admin'], array_column($this->staffGet($user, '/api/v1/admin/security/csp-violations?filter[class]=investigate')->json('data'), 'app'));
        $this->assertSame([], $this->staffGet($user, '/api/v1/admin/security/csp-violations?filter[class]=extension')->json('data'));
        $this->assertSame(['admin'], array_column($this->staffGet($user, '/api/v1/admin/security/csp-violations?filter[app]=admin')->json('data'), 'app'));
        $this->assertCount(3, $this->staffGet($user, '/api/v1/admin/security/csp-violations?filter[range]=7d')->json('data'));
        $this->staffGet($user, '/api/v1/admin/security/csp-violations?filter[range]=1y')->assertStatus(422);
    }
}
