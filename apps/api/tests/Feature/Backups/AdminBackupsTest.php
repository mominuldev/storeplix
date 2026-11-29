<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Backups\BackupOverview;
use App\Domain\Identity\Models\User;
use App\Domain\Identity\Support\SessionSurface;
use App\Domain\Observability\Incidents\IncidentService;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\Route as Router;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\BackupFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9B §7, §2, P9B-13, S368 – S370: the read-only admin API — every route × SA / BI / SU / RO + merchant session +
 * impersonation + guest; no non-GET route under /admin/backups; overview / list / detail shapes (openapi 1.29.0); list
 * filters, cursor and total; drill 404s; no secret in any response.
 */
#[Group('backups')]
#[Group('security')]
class AdminBackupsTest extends TestCase
{
    use BackupFixtures, PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['admin.ip_allowlist' => []]);
        $this->monitorBackups();
    }

    private function staffGet(User $user, string $uri): TestResponse
    {
        return $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson($uri);
    }

    public function test_routes_are_get_only_with_view_system_health(): void
    {
        $found = [];
        foreach (Router::getRoutes()->getRoutes() as $route) {
            if (! str_starts_with($route->uri(), 'api/v1/admin/backups')) {
                continue;
            }
            $methods = array_values(array_diff($route->methods(), ['HEAD']));
            $this->assertSame(['GET'], $methods, $route->uri().' must be read-only (S368)');
            $middleware = $route->gatherMiddleware();
            $this->assertContains('platform.can:view_system_health', $middleware);
            $this->assertContains('throttle:admin-health', $middleware);
            foreach (['auth:sanctum', 'surface:admin', 'platform', 'platform.ip', 'throttle:admin'] as $m) {
                $this->assertContains($m, $middleware, $route->uri());
            }
            $found[] = $route->uri();
        }
        sort($found);
        $this->assertSame(['api/v1/admin/backups', 'api/v1/admin/backups/drills', 'api/v1/admin/backups/drills/{drill}', 'api/v1/admin/backups/runs'], $found);
        // the machine endpoints are POST only and carry the bearer middleware
        foreach (['runs', 'drills', 'status'] as $path) {
            $route = Router::getRoutes()->getByName('internal.backups.'.$path);
            $this->assertSame(['POST'], $route->methods());
            $this->assertContains('throttle:backup-report', $route->gatherMiddleware());
        }
    }

    public function test_role_matrix_merchant_impersonation_and_guest(): void
    {
        $this->healthyBackups();
        $drill = $this->addDrill('failed', 2);
        $reads = ['/api/v1/admin/backups', '/api/v1/admin/backups/runs', '/api/v1/admin/backups/drills', "/api/v1/admin/backups/drills/{$drill}"];
        foreach (PlatformRole::cases() as $role) {
            $user = $this->staffUser($role);
            foreach ($reads as $uri) {
                $this->staffGet($user, $uri)->assertOk();
            }
        }
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        foreach ([
            'merchant' => [User::factory()->create(), SessionSurface::MERCHANT],
            'merchant session of a super admin' => [$sa, SessionSurface::MERCHANT],
            'impersonation session' => [$sa, SessionSurface::IMPERSONATION],
        ] as $case => [$user, $surface]) {
            foreach ($reads as $uri) {
                $this->asAdminSurface($surface)->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson($uri)->assertForbidden();
            }
        }
        // a merchant with a tenant header gets nothing either
        [$merchant, $tenant] = $this->merchant();
        $this->flushHeaders()->withHeaders($this->tenantHeaders($merchant, $tenant))->getJson('/api/v1/admin/backups')->assertForbidden();
        $this->flushSession();
        $this->app['auth']->forgetGuards();
        foreach ($reads as $uri) {
            $this->flushHeaders()->withHeaders(['Referer' => self::ADMIN_ORIGIN.'/'])->getJson($uri)->assertUnauthorized();
        }
    }

    public function test_overview_shape_policy_and_no_secrets(): void
    {
        $secrets = ['AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'cipher-pass-do-not-leak', 'https://s3.secret-endpoint.example', 'restore-db-password'];
        config([
            'backups.repository.bucket' => 'storeplix-backups-prod', 'backups.repository.region' => 'ap-southeast-1',
            'backups.report_token' => 'report-token-0123456789abcdef0123456789',
            'database.connections.pgsql_restore.password' => 'restore-db-password',
        ]);
        foreach (['PGBACKREST_REPO1_S3_KEY' => $secrets[0], 'PGBACKREST_REPO1_S3_KEY_SECRET' => $secrets[1], 'PGBACKREST_REPO1_CIPHER_PASS' => $secrets[2], 'PGBACKREST_REPO1_S3_ENDPOINT' => $secrets[3]] as $k => $v) {
            putenv("{$k}={$v}");
        }
        $this->healthyBackups();
        app(IncidentService::class)->openFromAlert('backup_stale', 'backups', 'Last successful base backup 31 h ago (threshold 26 h)', CarbonImmutable::now());
        BackupOverview::forget();
        $response = $this->staffGet($this->staffUser(PlatformRole::ReadOnly), '/api/v1/admin/backups')->assertOk();
        $data = $response->json('data');
        $this->assertSame(['summary', 'policy', 'alert_rules', 'open_incidents', 'runbook_url'], array_keys($data));
        $this->assertSame(['status', 'status_reasons', 'mode', 'monitored', 'configured', 'recovery_window', 'last_full', 'last_differential', 'wal',
            'repository', 'last_drill', 'drill_overdue_days', 'next_drill_due_at', 'reported_at', 'stale'], array_keys($data['summary']));
        $this->assertSame('operational', $data['summary']['status']);
        $this->assertSame([], $data['summary']['status_reasons']);
        $this->assertTrue($data['summary']['configured']);
        $this->assertSame(['id', 'label', 'started_at', 'finished_at', 'duration_seconds', 'size_bytes'], array_keys($data['summary']['last_full']));
        $this->assertSame(['state', 'last_archived_at', 'lag_seconds', 'failures_24h', 'last_failure_message'], array_keys($data['summary']['wal']));
        $this->assertSame(['size_bytes', 'full_count', 'differential_count', 'wal_size_bytes', 'encrypted'], array_keys($data['summary']['repository']));
        $this->assertSame(['id', 'number', 'started_at', 'duration_seconds', 'result', 'checks_passed', 'checks_total'], array_keys($data['summary']['last_drill']));
        $this->assertSame(['earliest_at', 'latest_at', 'days'], array_keys($data['summary']['recovery_window']));

        $policy = $data['policy'];
        $this->assertSame(['mode', 'schedule', 'timezone', 'retention_days', 'encryption', 'repository', 'targets', 'drill_interval_days',
            'drill_overdue_after_days', 'report_interval_minutes', 'thresholds', 'object_storage', 'redis'], array_keys($policy));
        $this->assertSame(['full' => 'Sunday 02:00', 'differential' => 'Daily 02:00 except Sunday', 'wal_archive_timeout_seconds' => 60], $policy['schedule']);
        $this->assertSame(['type' => 's3', 'bucket' => 'storeplix-backups-prod', 'region' => 'ap-southeast-1'], $policy['repository']);
        $this->assertSame(['rpo_seconds' => 300, 'rto_seconds' => 3600], $policy['targets']);
        $this->assertSame(['base_backup_max_age_hours' => 26, 'wal_max_lag_minutes' => 10], $policy['thresholds']);
        $this->assertSame(35, $policy['drill_overdue_after_days']);
        $this->assertSame(['persistence' => 'AOF everysec', 'backed_up' => false], $policy['redis']);
        $this->assertSame(['backup_stale', 'wal_archive_stale', 'restore_drill_overdue'], array_column($data['alert_rules'], 'key'));
        $this->assertCount(1, $data['open_incidents']);
        $this->assertSame('docs/deployment/BACKUP-RESTORE.md', $data['runbook_url']);

        $raw = (string) $response->getContent();
        foreach ([...$secrets, 'report-token-0123456789abcdef0123456789'] as $secret) {
            $this->assertStringNotContainsString($secret, $raw, 'S370');
        }
        foreach (array_keys(['PGBACKREST_REPO1_S3_KEY' => 1, 'PGBACKREST_REPO1_S3_KEY_SECRET' => 1, 'PGBACKREST_REPO1_CIPHER_PASS' => 1, 'PGBACKREST_REPO1_S3_ENDPOINT' => 1]) as $k) {
            putenv($k);
        }
    }

    public function test_overview_when_nothing_was_reported(): void
    {
        $data = $this->staffGet($this->staffUser(), '/api/v1/admin/backups')->assertOk()->json('data.summary');
        $this->assertSame('unknown', $data['status']);
        $this->assertSame(['No backup report yet'], $data['status_reasons']);
        $this->assertFalse($data['configured']);
        $this->assertNull($data['last_full']);
        $this->assertNull($data['last_drill']);
        $this->assertSame('unknown', $data['wal']['state']);
        $this->assertNull($data['reported_at']);
        $this->assertFalse($data['stale']);
    }

    public function test_runs_list_filters_cursor_and_total(): void
    {
        for ($i = 0; $i < 5; $i++) {
            $this->addRun('differential', 'succeeded', 86400 * ($i + 1));
        }
        $this->addRun('full', 'succeeded', 7 * 86400);
        $this->addRun('differential', 'failed', 3600, null, null, 'ERROR: [082]');
        $this->addRun('archive_check', 'succeeded', 600, null, null);
        $staff = $this->staffUser(PlatformRole::Support);

        $page = $this->staffGet($staff, '/api/v1/admin/backups/runs?per_page=3')->assertOk();
        $this->assertSame(8, $page->json('meta.total'));
        $this->assertSame(3, $page->json('meta.per_page'));
        $this->assertCount(3, $page->json('data'));
        $this->assertSame(['id', 'kind', 'label', 'description', 'started_at', 'finished_at', 'duration_seconds', 'size_bytes', 'status', 'error'], array_keys($page->json('data.0')));
        $this->assertSame('archive_check', $page->json('data.0.kind'), 'newest finished first');
        $this->assertSame('WAL archive round trip', $page->json('data.0.description'));
        $seen = array_column($page->json('data'), 'id');
        $cursor = $page->json('meta.next_cursor');
        while ($cursor !== null) {
            $next = $this->staffGet($staff, '/api/v1/admin/backups/runs?per_page=3&cursor='.urlencode($cursor))->assertOk();
            $seen = [...$seen, ...array_column($next->json('data'), 'id')];
            $cursor = $next->json('meta.next_cursor');
        }
        $this->assertCount(8, array_unique($seen));

        $this->assertSame(6, $this->staffGet($staff, '/api/v1/admin/backups/runs?filter[kind]=differential')->json('meta.total'));
        $failed = $this->staffGet($staff, '/api/v1/admin/backups/runs?filter[status]=failed')->assertOk();
        $this->assertSame(1, $failed->json('meta.total'));
        $this->assertSame('ERROR: [082]', $failed->json('data.0.error'));
        $this->staffGet($staff, '/api/v1/admin/backups/runs?filter[kind]=incremental')->assertStatus(422);
        $this->staffGet($staff, '/api/v1/admin/backups/runs?filter[tenant]=x')->assertStatus(422);
        $this->staffGet($staff, '/api/v1/admin/backups/runs?per_page=101')->assertStatus(422);
    }

    public function test_drills_list_and_detail(): void
    {
        $old = $this->addDrill('passed', 40);
        $failed = $this->addDrill('failed', 10);
        $staff = $this->staffUser(PlatformRole::Billing);
        $list = $this->staffGet($staff, '/api/v1/admin/backups/drills')->assertOk();
        $this->assertSame(2, $list->json('meta.total'));
        $this->assertSame($failed, $list->json('data.0.id'));
        $this->assertSame(['id', 'number', 'reference', 'started_at', 'finished_at', 'target_time', 'run_by', 'host', 'durations', 'target_seconds',
            'result', 'checks_passed', 'checks_total'], array_keys($list->json('data.0')));
        $this->assertSame((int) $list->json('data.1.number') + 1, (int) $list->json('data.0.number'));
        $this->assertSame(sprintf('DRILL-%04d', $list->json('data.0.number')), $list->json('data.0.reference'));
        $this->assertSame(1, $this->staffGet($staff, '/api/v1/admin/backups/drills?filter[result]=passed')->json('meta.total'));
        $this->staffGet($staff, '/api/v1/admin/backups/drills?filter[result]=ok')->assertStatus(422);

        $detail = $this->staffGet($staff, '/api/v1/admin/backups/drills/'.strtoupper($failed))->assertOk();
        $this->assertSame('failed', $detail->json('data.result'));
        $this->assertCount(12, $detail->json('data.checks'));
        $this->assertSame('Row counts sane', collect($detail->json('data.checks'))->firstWhere('key', 'row_counts_sane')['label']);
        $this->assertSame('infrastructure/backup/restore-drill.sh', $detail->json('data.report_source'));
        $this->staffGet($staff, '/api/v1/admin/backups/drills/'.$old)->assertOk()->assertJsonPath('data.result', 'passed');

        foreach (['not-a-ulid', '01JZZZZZZZZZZZZZZZZZZZZZZZ', str_repeat('a', 27)] as $bad) {
            $this->staffGet($staff, '/api/v1/admin/backups/drills/'.$bad)->assertNotFound()->assertJsonPath('error.code', 'not_found');
        }
    }
}
