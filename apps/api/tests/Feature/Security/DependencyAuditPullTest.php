<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Security\Dependencies\DependencyAuditPuller;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use PHPUnit\Framework\Attributes\Group;
use Tests\TestCase;
use ZipArchive;

/**
 * PHASE-9D §3 / P9D-24 (S406) `security:pull-dependency-audit`: fixed GitHub host with the token, artifact zip through an
 * allowlisted redirect without the token, 5 MB cap, schema validation, never the raw file; ignored / resolved
 * transitions; idempotent per run; no token = no pull.
 */
#[Group('findings')]
#[Group('security')]
class DependencyAuditPullTest extends TestCase
{
    use RefreshDatabase;

    private const REPO = 'acme/storeplix';

    private const API = 'https://api.github.com/repos/acme/storeplix/actions';

    private const BLOB = 'https://pipelines.actions.githubusercontent.com/serviceHosts/abc/_apis/artifact/zip?sig=xyz';

    protected function setUp(): void
    {
        parent::setUp();
        config(['security.dependency_audit.token' => 'github_pat_test_0123456789', 'security.dependency_audit.repository' => self::REPO]);
    }

    /** @return array<string, mixed> */
    private function report(string $runId = '9001', array $overrides = []): array
    {
        return array_replace([
            'schema' => 'storeplix.dependency-audit.v1',
            'run_id' => $runId,
            'commit_sha' => 'a1b2c3d4e5f6',
            'started_at' => '2026-12-05T01:00:00Z',
            'finished_at' => '2026-12-05T01:04:00Z',
            'unknown_top_level' => 'ignored',
            'ecosystems' => [
                ['key' => 'composer', 'packages' => 120, 'result' => 'failed', 'duration_seconds' => 20, 'advisories' => [
                    ['advisory_id' => 'PKSA-aaaa', 'package' => 'vendor/one', 'title' => str_repeat('T', 300), 'severity' => 'high',
                        'installed_version' => '1.0.0', 'fixed_version' => null, 'dev_only' => false, 'apps' => ['api']],
                ]],
                ['key' => 'pnpm', 'packages' => 900, 'result' => 'passed', 'duration_seconds' => 30, 'advisories' => [
                    ['advisory_id' => 'GHSA-bbbb', 'package' => 'esbuild', 'title' => 'Dev server', 'severity' => 'moderate',
                        'installed_version' => '0.24.0', 'fixed_version' => '0.25.0', 'dev_only' => true, 'apps' => ['merchant-dashboard']],
                ]],
            ],
            'exceptions' => [
                ['advisory_id' => 'GHSA-bbbb', 'package' => 'esbuild', 'reason' => 'dev only, never shipped', 'owner' => 'x', 'expires_on' => CarbonImmutable::now()->addDays(10)->toDateString()],
            ],
        ], $overrides);
    }

    private function zip(string $json, string $name = 'dependency-audit.json'): string
    {
        $tmp = (string) tempnam(sys_get_temp_dir(), 'sp-test-zip-');
        $zip = new ZipArchive;
        $zip->open($tmp, ZipArchive::OVERWRITE);
        $zip->addFromString($name, $json);
        $zip->close();
        $bytes = (string) file_get_contents($tmp);
        @unlink($tmp);

        return $bytes;
    }

    /** @param array<string, mixed>|string $report */
    private function fakeGithub(array|string $report, string $runId = '9001', string $location = self::BLOB, ?string $zip = null): void
    {
        $zip ??= $this->zip(is_string($report) ? $report : (string) json_encode($report));
        $this->freshHttp();
        Http::fake([
            self::API.'/workflows/security-scheduled.yml/runs*' => Http::response(['workflow_runs' => [['id' => (int) $runId, 'conclusion' => 'success']]]),
            self::API."/runs/{$runId}/artifacts*" => Http::response(['artifacts' => [
                ['id' => 5, 'name' => 'dependency-audit-summary', 'expired' => false],
                ['id' => 77, 'name' => 'dependency-audit', 'expired' => false, 'size_in_bytes' => strlen($zip)],
            ]]),
            self::API.'/artifacts/77/zip' => Http::response('', 302, ['Location' => $location]),
            'pipelines.actions.githubusercontent.com/*' => Http::response($zip, 200),
            '*' => Http::response('unexpected', 500),
        ]);
    }

    /** A second Http::fake() appends stubs behind the first; start from a clean factory each time. */
    private function freshHttp(): void
    {
        Http::swap(new Factory);
        Http::preventStrayRequests();
    }

    public function test_pull_stores_run_and_advisories_without_the_raw_file(): void
    {
        $this->fakeGithub($this->report());
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Stored dependency audit run 9001.')->assertSuccessful();

        $run = $this->platformTable('dependency_audit_runs')->first();
        $this->assertSame('9001', $run->source_run_id);
        $this->assertSame('failed', $run->result);
        $this->assertSame(1, (int) $run->ignored_count);
        $this->assertSame(['critical' => 0, 'high' => 1, 'moderate' => 0, 'low' => 0], json_decode((string) $run->counts, true));
        $this->assertStringNotContainsString('advisories', (string) $run->ecosystems, 'summaries only');

        $one = $this->platformTable('dependency_advisories')->where('advisory_id', 'PKSA-aaaa')->first();
        $this->assertSame('open', $one->status);
        $this->assertSame(200, mb_strlen((string) $one->title));
        $esbuild = $this->platformTable('dependency_advisories')->where('advisory_id', 'GHSA-bbbb')->first();
        $this->assertSame('ignored', $esbuild->status);
        $this->assertNotNull($esbuild->ignored_until);

        // Token only to api.github.com; the blob host gets no Authorization header; no redirect was followed by the client.
        Http::assertSent(fn (Request $r) => str_starts_with($r->url(), 'https://api.github.com/') && $r->hasHeader('Authorization', 'Bearer github_pat_test_0123456789'));
        Http::assertSent(fn (Request $r) => str_starts_with($r->url(), 'https://pipelines.actions.githubusercontent.com/') && ! $r->hasHeader('Authorization'));
    }

    public function test_same_run_again_is_no_new_run_and_does_not_download(): void
    {
        $this->fakeGithub($this->report());
        $this->artisan('security:pull-dependency-audit')->assertSuccessful();
        $this->artisan('security:pull-dependency-audit')->expectsOutput('No new run.')->assertSuccessful();
        $this->assertSame(1, $this->platformTable('dependency_audit_runs')->count());
        Http::assertSentCount(4 + 1); // runs, artifacts, zip, blob, then runs only
    }

    public function test_resolved_and_reappearing_transitions(): void
    {
        $this->fakeGithub($this->report('9001'));
        $this->artisan('security:pull-dependency-audit')->assertSuccessful();
        $first = $this->platformTable('dependency_advisories')->where('advisory_id', 'PKSA-aaaa')->value('first_seen_at');

        $this->travel(2)->hours();
        $second = $this->report('9002', ['finished_at' => '2026-12-05T05:00:00Z']);
        $second['ecosystems'][0]['advisories'] = [];
        $second['exceptions'] = [];
        $this->fakeGithub($second, '9002');
        $this->artisan('security:pull-dependency-audit')->assertSuccessful();
        $this->assertNotNull($this->platformTable('dependency_advisories')->where('advisory_id', 'PKSA-aaaa')->value('resolved_at'));
        $this->assertSame('open', $this->platformTable('dependency_advisories')->where('advisory_id', 'GHSA-bbbb')->value('status'), 'exception gone → open');

        $this->travel(2)->hours();
        $this->fakeGithub($this->report('9003', ['finished_at' => '2026-12-05T09:00:00Z']), '9003');
        $this->artisan('security:pull-dependency-audit')->assertSuccessful();
        $row = $this->platformTable('dependency_advisories')->where('advisory_id', 'PKSA-aaaa')->first();
        $this->assertNull($row->resolved_at, 'reappeared');
        $this->assertSame((string) $first, (string) $row->first_seen_at, 'first_seen_at kept');
    }

    public function test_expired_exception_does_not_ignore(): void
    {
        $report = $this->report();
        $report['exceptions'][0]['expires_on'] = CarbonImmutable::now()->subDay()->toDateString();
        $this->fakeGithub($report);
        $this->artisan('security:pull-dependency-audit')->assertSuccessful();
        $this->assertSame('open', $this->platformTable('dependency_advisories')->where('advisory_id', 'GHSA-bbbb')->value('status'));
    }

    public function test_redirect_off_the_allowlist_is_refused(): void
    {
        Log::spy();
        foreach (['https://evil.example.com/a.zip', 'http://pipelines.actions.githubusercontent.com/a', 'https://actions.githubusercontent.com.evil.io/a'] as $location) {
            $this->fakeGithub($this->report(), '9001', $location);
            $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: redirect_refused')->assertFailed();
        }
        Http::assertNotSent(fn (Request $r) => str_contains($r->url(), 'evil'));
        Log::shouldHaveReceived('warning')->with(DependencyAuditPuller::REJECTED_EVENT, ['reason' => 'redirect_refused'])->times(3);
        $this->assertSame(0, $this->platformTable('dependency_audit_runs')->count());
    }

    public function test_invalid_schema_and_json_are_rejected(): void
    {
        foreach ([
            'invalid_schema' => $this->report('9001', ['schema' => 'other.v2']),
            'invalid_schema ' => $this->report('9001', ['ecosystems' => [['key' => 'npm', 'packages' => 1, 'result' => 'passed', 'duration_seconds' => 1, 'advisories' => []]]]),
            'invalid_json' => '{not json',
        ] as $reason => $report) {
            $this->fakeGithub($report);
            $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: '.trim($reason))->assertFailed();
        }
        $bad = $this->report();
        $bad['ecosystems'][0]['advisories'][0]['severity'] = 'catastrophic';
        $this->fakeGithub($bad);
        $this->artisan('security:pull-dependency-audit')->assertFailed();
        $this->fakeGithub($this->report('1234'));
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: run_mismatch')->assertFailed();
        $this->assertSame(0, $this->platformTable('dependency_audit_runs')->count());
    }

    public function test_size_cap(): void
    {
        config(['security.dependency_audit.max_bytes' => 2048]);
        $report = $this->report();
        $report['ecosystems'][0]['advisories'][0]['title'] = str_repeat('x', 4000);
        // compressible JSON keeps the zip small, but the JSON inside is over the cap
        $this->fakeGithub($report);
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: too_large')->assertFailed();

        $this->fakeGithub($this->report(), '9001', self::BLOB, random_bytes(4096));
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: too_large')->assertFailed();
        $this->assertSame(0, $this->platformTable('dependency_audit_runs')->count());
    }

    public function test_bad_zip_and_missing_file(): void
    {
        $this->fakeGithub($this->report(), '9001', self::BLOB, 'not a zip at all');
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: bad_zip')->assertFailed();
        $this->fakeGithub($this->report(), '9001', self::BLOB, $this->zip('{}', 'other.json'));
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: bad_zip')->assertFailed();
    }

    public function test_no_token_or_repository_means_no_pull(): void
    {
        Http::fake();
        config(['security.dependency_audit.token' => '']);
        $this->artisan('security:pull-dependency-audit')->assertSuccessful();
        config(['security.dependency_audit.token' => 'x', 'security.dependency_audit.repository' => 'not a repo/../x']);
        $this->artisan('security:pull-dependency-audit')->assertSuccessful();
        Http::assertNothingSent();
    }

    public function test_github_error_and_no_successful_run(): void
    {
        Http::fake([self::API.'/*' => Http::response(['message' => 'Bad credentials'], 401)]);
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: http_error')->assertFailed();
        $this->freshHttp();
        Http::fake([self::API.'/*' => Http::response(['workflow_runs' => []])]);
        $this->artisan('security:pull-dependency-audit')->expectsOutput('Dependency audit rejected: no_run')->assertFailed();
    }
}
