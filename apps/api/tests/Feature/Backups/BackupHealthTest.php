<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Backups\BackupFakeFlag;
use App\Domain\Backups\BackupHealth;
use App\Domain\Backups\BackupPresenter;
use App\Domain\Observability\Alerts\AlertEvaluator;
use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Observability\Health\Checks\InternalChecks;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use App\Support\Observability\Metrics\MetricsRenderer;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Mail;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\BackupFixtures;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9B §5, §6 (P9B-9 – P9B-12, P9B-17, S377): the `backups` component status matrix (every P9B-11 rule, stale,
 * live / fake vs snapshot WAL, managed mode, unknown), card rows + `backup` extras, the three alert rules ok / firing /
 * no_data and an evaluator incident on `backups`, and the gauges (no tenant / host / bucket label).
 */
#[Group('backups')]
#[Group('observability')]
class BackupHealthTest extends TestCase
{
    use BackupFixtures, ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['admin.ip_allowlist' => []]);
        $this->monitorBackups();
    }

    protected function tearDown(): void
    {
        BackupFakeFlag::clear();
        parent::tearDown();
    }

    /** @return array{0: string, 1: list<string>} */
    private function evaluate(): array
    {
        return BackupHealth::evaluate(app(BackupHealth::class)->facts());
    }

    public function test_component_shown_only_when_monitored(): void
    {
        $this->assertContains('backups', ComponentCatalog::components());
        $this->assertSame('backups', ComponentCatalog::internal()[count(ComponentCatalog::internal()) - 1]);
        $this->assertSame('Base backups · WAL · PITR', ComponentCatalog::subtitle('backups'));
        $this->assertContains('backups', ComponentCatalog::monitoredKeys());
        $this->monitorBackups(false);
        $this->assertNotContains('backups', ComponentCatalog::components());
        $this->assertNotContains('backups', ComponentCatalog::tracked());
        $this->assertContains('backups', ComponentCatalog::monitoredKeys(), 'incidents may still name it');
    }

    public function test_unknown_until_anything_is_reported(): void
    {
        $this->assertSame(['unknown', ['No backup report yet']], $this->evaluate());
        $state = app(InternalChecks::class)->run('backups');
        $this->assertSame('unknown', $state['status']);
        $this->assertSame('No backup report yet', $state['reason']);
    }

    public function test_healthy_is_operational(): void
    {
        $this->healthyBackups();
        $this->assertSame(['operational', []], $this->evaluate());
        $state = app(BackupHealth::class)->state();
        $this->assertNull($state['reason']);
        $this->assertSame(5 * 3600, $state['metrics']['base_backup_age_seconds']);
        $this->assertSame('passed', $state['metrics']['last_drill_result']);
        $this->assertSame(14.0, $state['metrics']['recovery_window_days']);
        $this->assertLessThanOrEqual(120, $state['metrics']['wal_lag_seconds']);
    }

    public function test_base_backup_rules(): void
    {
        $this->addDrill('passed', 5);
        $this->addSnapshot(60);
        $this->assertSame(['down', ['No successful backup']], $this->evaluate());

        $this->addRun('differential', 'succeeded', 31 * 3600 + 120);
        $this->assertSame(['down', ['Last backup 31 h ago']], $this->evaluate());

        $this->addRun('full', 'succeeded', 20 * 3600);
        $this->assertSame(['operational', []], $this->evaluate());

        $this->addRun('differential', 'failed', 3600, null, null, 'ERROR: [082]');
        $this->assertSame(['degraded', ['Last backup failed']], $this->evaluate());

        $this->addRun('archive_check', 'failed', 600, null, null);
        $this->assertSame(['degraded', ['Last backup failed', 'Last archive check failed']], $this->evaluate());
    }

    public function test_a_failed_attempt_with_a_stale_success_is_down_not_degraded(): void
    {
        $this->addRun('full', 'succeeded', 40 * 3600);
        $this->addRun('differential', 'failed', 3600);
        $this->addDrill('passed', 5);
        $this->addSnapshot(60);
        $this->assertSame(['down', ['Last backup 40 h ago']], $this->evaluate());
    }

    public function test_wal_rules_from_the_snapshot(): void
    {
        $now = CarbonImmutable::now();
        $this->addRun('full', 'succeeded', 3600);
        $this->addDrill('passed', 5);
        // failing: 375 → 412 over 24 h, a failure newer than the last success
        $this->addSnapshot(20 * 3600, ['failed_count' => 375]);
        $this->addSnapshot(10 * 3600, ['failed_count' => 2]); // counter reset counts from 0
        $this->addSnapshot(60, ['failed_count' => 37, 'last_archived_at' => $now->subMinutes(47)->toIso8601ZuluString(),
            'last_failed_at' => $now->subSeconds(90)->toIso8601ZuluString(), 'last_failed_wal' => '00000001000000A2000000F3']);
        [$status, $reasons] = $this->evaluate();
        $this->assertSame('down', $status);
        $this->assertSame(['WAL archiving failing · 37 failures in 24 h'], $reasons);
        $summary = BackupPresenter::summary(app(BackupHealth::class)->facts());
        $this->assertSame('failing', $summary['wal']['state']);
        $this->assertSame(37, $summary['wal']['failures_24h']);
        $this->assertSame('Failed to archive 00000001000000A2000000F3', $summary['wal']['last_failure_message']);
    }

    public function test_wal_off_and_stale(): void
    {
        $now = CarbonImmutable::now();
        $this->addRun('full', 'succeeded', 3600);
        $this->addDrill('passed', 5);
        $this->addSnapshot(120, ['archive_mode' => 'off']);
        $this->assertSame(['down', ['WAL archiving off']], $this->evaluate());
        $this->addSnapshot(60, ['last_archived_at' => $now->subMinutes(14)->toIso8601ZuluString()]);
        $this->assertSame(['down', ['WAL archived 14 min ago']], $this->evaluate());
    }

    public function test_stale_reports_are_degraded_and_wal_unknown(): void
    {
        $this->addRun('full', 'succeeded', 3 * 3600);
        $this->addDrill('passed', 5, 2400, 3 * 3600);
        $this->addSnapshot(42 * 60);
        [$status, $reasons] = $this->evaluate();
        $this->assertSame('degraded', $status);
        $this->assertSame(['No report from the backup host for 42 min'], $reasons);
        $f = app(BackupHealth::class)->facts();
        $this->assertTrue($f['stale']);
        $this->assertSame('unknown', $f['wal']['state'], 'a snapshot older than 30 min is not used for WAL');
    }

    public function test_drill_rules(): void
    {
        $this->addRun('full', 'succeeded', 3600);
        $this->addSnapshot(60);
        $this->assertSame(['degraded', ['No restore drill yet']], $this->evaluate());
        $this->addDrill('passed', 41);
        $this->assertSame(['degraded', ['Restore drill overdue (41 days)']], $this->evaluate());
        $this->addDrill('failed', 12);
        $this->assertSame(['degraded', ['Restore drill overdue (41 days)', 'Last restore drill failed']], $this->evaluate());
        $summary = BackupPresenter::summary(app(BackupHealth::class)->facts());
        $this->assertSame(41, $summary['drill_overdue_days']);
        $this->assertSame('failed', $summary['last_drill']['result']);
        $this->addDrill('passed', 1);
        $this->assertSame(['operational', []], $this->evaluate());
        $summary = BackupPresenter::summary(app(BackupHealth::class)->facts());
        $this->assertNull($summary['drill_overdue_days']);
        $this->assertNotNull($summary['next_drill_due_at']);
    }

    public function test_reasons_are_worst_first(): void
    {
        $this->addRun('full', 'succeeded', 30 * 3600);
        $this->addSnapshot(60, ['archive_mode' => 'off']);
        [$status, $reasons] = $this->evaluate();
        $this->assertSame('down', $status);
        $this->assertSame(['Last backup 30 h ago', 'WAL archiving off', 'No restore drill yet'], $reasons);
    }

    public function test_managed_mode_applies_only_drill_and_staleness_rules(): void
    {
        config(['backups.mode' => 'managed']);
        $this->addDrill('passed', 5);
        $this->assertSame(['operational', []], $this->evaluate());
        $this->assertSame('unknown', app(BackupHealth::class)->facts()['wal']['state']);
        $this->addDrill('failed', 1);
        $this->assertSame(['degraded', ['Last restore drill failed']], $this->evaluate());
    }

    public function test_fake_wal_state_wins_outside_production_only(): void
    {
        $this->healthyBackups();
        BackupFakeFlag::write('down', ['archive_mode' => 'on', 'last_archived_offset_seconds' => 47 * 60, 'failed_count' => 9, 'last_failed_offset_seconds' => 30]);
        $this->assertSame('failing', app(BackupHealth::class)->facts()['wal']['state']);
        $this->app['env'] = 'production';
        $this->assertSame('ok', app(BackupHealth::class)->facts()['wal']['state']);
    }

    public function test_live_wal_read_on_postgres(): void
    {
        if (DB::connection()->getDriverName() !== 'pgsql') {
            $this->markTestSkipped('Needs Postgres (pg_stat_archiver).');
        }
        $this->healthyBackups();
        config(['backups.wal_source' => 'auto']);
        $archiveMode = (string) DB::selectOne("select current_setting('archive_mode') as m")->m;
        $state = app(BackupHealth::class)->facts()['wal']['state'];
        $archiveMode === 'off' ? $this->assertSame('off', $state) : $this->assertContains($state, ['ok', 'stale', 'failing', 'unknown']);
        config(['backups.wal_source' => 'snapshot']);
        $this->assertSame('ok', app(BackupHealth::class)->facts()['wal']['state']);
    }

    public function test_card_rows_and_backup_extras_on_the_overview(): void
    {
        $this->addRun('full', 'succeeded', 31 * 3600);
        $this->addSnapshot(60, ['last_archived_at' => CarbonImmutable::now()->subMinutes(14)->toIso8601ZuluString()]);
        $this->addDrill('failed', 3);
        $state = app(InternalChecks::class)->run('backups');
        $this->obsState()->write(['backups' => $state], CarbonImmutable::now());
        $staff = $this->staffUser();
        $platform = $this->asAdminSurface()->withHeaders($this->adminHeaders($staff))->getJson('/api/v1/admin/health')->assertOk()->json('data.groups.0.components');
        $card = collect($platform)->firstWhere('key', 'backups');
        $this->assertSame('backups', end($platform)['key'], 'last of Platform services');
        $this->assertSame('down', $card['status']);
        $this->assertSame('Last backup 31 h ago', $card['status_reason']);
        $this->assertSame('Base backups · WAL · PITR', $card['subtitle']);
        $this->assertEquals(['recovery_window_days' => 14, 'last_drill_result' => 'failed'], $card['backup']);
        $rows = collect($card['metrics'])->keyBy('key');
        $this->assertSame(['base_backup_age', 'wal_lag', 'last_drill'], $rows->keys()->all());
        $this->assertSame('Last base backup', $rows['base_backup_age']['label']);
        $this->assertSame('seconds_ago', $rows['base_backup_age']['unit']);
        $this->assertSame('danger', $rows['base_backup_age']['tone']);
        $this->assertSame('warning', $rows['wal_lag']['tone']);
        $this->assertSame('warning', $rows['last_drill']['tone']);
        // other cards carry no `backup` key
        $this->assertArrayNotHasKey('backup', $platform[0]);
    }

    public function test_rules_no_data_ok_firing_and_an_incident_on_backups(): void
    {
        $rules = fn () => app(AlertRules::class)->compute();
        // not monitored → no_data
        $this->monitorBackups(false);
        $this->healthyBackups();
        foreach (AlertRules::BACKUP_KEYS as $key) {
            $this->assertSame('no_data', $rules()[$key]['state'], $key);
        }
        // monitored + healthy → ok
        $this->monitorBackups();
        foreach (AlertRules::BACKUP_KEYS as $key) {
            $this->assertSame('ok', $rules()[$key]['state'], $key);
        }
        // managed: the first two no_data
        config(['backups.mode' => 'managed']);
        $r = $rules();
        $this->assertSame('no_data', $r['backup_stale']['state']);
        $this->assertSame('no_data', $r['wal_archive_stale']['state']);
        $this->assertSame('ok', $r['restore_drill_overdue']['state']);
        config(['backups.mode' => 'pgbackrest']);

        // firing
        $this->platformTable('backup_runs')->delete();
        $this->platformTable('restore_drills')->delete();
        $this->addRun('full', 'succeeded', 31 * 3600);
        $this->addDrill('passed', 41);
        $this->addSnapshot(30, ['last_archived_at' => CarbonImmutable::now()->subMinutes(14)->toIso8601ZuluString()]);
        $r = $rules();
        $this->assertSame(['backups' => 'Last successful base backup 31 h ago (threshold 26 h)'], $r['backup_stale']['components']);
        $this->assertSame(['backups' => 'WAL last archived 14 min ago (threshold 10 min)'], $r['wal_archive_stale']['components']);
        $this->assertSame(['backups' => 'Last passed restore drill 41 days ago (threshold 35 days)'], $r['restore_drill_overdue']['components']);

        app(AlertEvaluator::class)->run();
        $incidents = ObservabilityDb::query(Incident::class)->where('source', 'alert')->where('alert_component', 'backups')->get()->keyBy('alert_rule');
        $this->assertSame(['backup_stale', 'restore_drill_overdue', 'wal_archive_stale'], $incidents->keys()->sort()->values()->all());
        $this->assertSame('sev2', $incidents['backup_stale']->severity);
        $this->assertSame('sev3', $incidents['restore_drill_overdue']->severity);
        $this->assertSame(['backups'], $incidents['backup_stale']->components);
        $this->assertSame('Base backup age · Backups', $incidents['backup_stale']->title);
        app(AlertEvaluator::class)->run();
        $this->assertSame(3, ObservabilityDb::query(Incident::class)->where('alert_component', 'backups')->count(), 'one incident per rule');

        // WAL unknown (snapshot too old) → wal rule no_data; no drill ever → firing "No passed restore drill"
        $this->platformTable('backup_status_reports')->delete();
        $this->platformTable('restore_drills')->delete();
        $r = $rules();
        $this->assertSame('no_data', $r['wal_archive_stale']['state']);
        $this->assertSame(['backups' => 'No passed restore drill (threshold 35 days)'], $r['restore_drill_overdue']['components']);
    }

    public function test_gauges_present_without_tenant_host_or_bucket_labels(): void
    {
        config(['backups.repository.bucket' => 'storeplix-backups-prod', 'backups.repository.region' => 'ap-southeast-1']);
        $this->healthyBackups();
        $this->addRun('archive_check', 'failed', 60, null, null);
        $body = app(MetricsRenderer::class)->render();
        foreach ([
            'storeplix_backups_monitored 1',
            'storeplix_backup_last_success_timestamp_seconds{kind="full"}',
            'storeplix_backup_last_success_timestamp_seconds{kind="differential"}',
            'storeplix_backup_last_success_timestamp_seconds{kind="archive_check"}',
            'storeplix_backup_last_success_timestamp_seconds{kind="restore_drill"}',
            'storeplix_backup_last_run_failed{kind="archive_check"} 1',
            'storeplix_backup_last_run_failed{kind="full"} 0',
            'storeplix_backup_last_report_timestamp_seconds ',
            'storeplix_wal_last_archived_timestamp_seconds ',
            'storeplix_wal_archive_failing 0',
            'storeplix_backup_repo_size_bytes 9000000000',
            'storeplix_restore_drill_duration_seconds 2400',
        ] as $needle) {
            $this->assertStringContainsString($needle, $body);
        }
        foreach (explode("\n", $body) as $line) {
            if (preg_match('/^storeplix_(backup|wal|restore_drill|backups)[a-z_]*(\{([^}]*)\})?\s/', $line, $m) === 1 && isset($m[3])) {
                preg_match_all('/([a-z_]+)="/', $m[3], $labels);
                $this->assertSame([], array_values(array_diff($labels[1], ['kind'])), $line);
            }
        }
        $this->assertStringNotContainsString('storeplix-backups-prod', $body);
        $this->assertStringNotContainsString('db-1', $body);

        // unknown → absent
        $this->platformTable('backup_status_reports')->delete();
        $body = app(MetricsRenderer::class)->render();
        $this->assertStringNotContainsString('storeplix_wal_archive_failing 0', $body);
        $this->assertStringNotContainsString('storeplix_backup_repo_size_bytes 9', $body);
    }
}
