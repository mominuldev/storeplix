<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Observability\Fake\FakeScenarios;
use App\Domain\Observability\Health\HealthReporter;
use App\Domain\Observability\Health\Models\HealthSample;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Observability\ObservabilityServiceProvider;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\File;
use Illuminate\Support\Facades\Mail;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9A P9A-32, S362, §10.4: `health:fake` seeds every screen (normal → all systems normal; degraded → Pathao
 * degraded + a queue over its threshold + queue_wait firing); `--hold` makes health:check replay it; `--clear` stops;
 * refused in production (command and boot check), and a short METRICS_TOKEN is refused in production.
 */
#[Group('observability')]
#[Group('security')]
class HealthFakeTest extends TestCase
{
    use ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['observability.fake_hold_path' => sys_get_temp_dir().'/storeplix-obs-hold-'.getmypid()]);
        File::delete(FakeScenarios::holdPath());
    }

    protected function tearDown(): void
    {
        File::delete(FakeScenarios::holdPath());
        parent::tearDown();
    }

    public function test_normal_scenario_reads_all_systems_normal(): void
    {
        $this->artisan('health:fake', ['--scenario' => 'normal', '--days' => 2])->assertSuccessful();
        $summary = app(HealthReporter::class)->summary();
        $this->assertSame('operational', $summary['overall_status']);
        $this->assertSame(0, $summary['counts']['degraded'] + $summary['counts']['down']);
        $this->assertGreaterThan(1000, ObservabilityDb::query(HealthSample::class)->count());
        $this->assertSame(2, ObservabilityDb::query(Incident::class)->where('status', 'resolved')->count());
        $this->assertFalse(File::exists(FakeScenarios::holdPath()));
    }

    public function test_degraded_scenario_with_hold_and_clear(): void
    {
        $this->staffUser(PlatformRole::SuperAdmin);
        $this->artisan('health:fake', ['--scenario' => 'degraded', '--days' => 1, '--hold' => true])->assertSuccessful();
        $this->assertSame('degraded', trim(File::get(FakeScenarios::holdPath())));

        $staff = $this->staffUser(PlatformRole::ReadOnly);
        $overview = $this->asAdminSurface()->withHeaders($this->adminHeaders($staff))->getJson('/api/v1/admin/health')->assertOk()->json('data');
        $this->assertSame('degraded', $overview['summary']['overall_status']);
        $this->assertSame(1, $overview['summary']['counts']['degraded']);
        $this->assertSame('pathao', $overview['summary']['worst'][0]['key']);
        $pathao = collect($overview['groups'][1]['components'])->firstWhere('key', 'pathao');
        $this->assertSame('degraded', $pathao['status']);
        $this->assertStringStartsWith('p95 ', $pathao['status_reason']);
        $this->assertSame('over_threshold', collect($overview['queues']['queues'])->firstWhere('name', 'tracking')['state']);
        $this->assertSame('firing', collect($overview['alert_rules'])->firstWhere('key', 'queue_wait')['state']);
        $this->assertGreaterThanOrEqual(1, $overview['summary']['open_incidents_count']);

        // the hold keeps health:check on the scenario
        $this->travel(2)->minutes();
        $this->artisan('health:check')->assertSuccessful();
        $this->assertSame('degraded', $this->obsState()->current()['pathao']['status']);
        $this->assertSame('operational', $this->obsState()->current()['api']['status']);

        $this->artisan('health:fake', ['--clear' => true])->assertSuccessful();
        $this->assertFalse(File::exists(FakeScenarios::holdPath()));
        $this->assertSame(0, ObservabilityDb::query(HealthSample::class)->count());
        $this->assertTrue(app(HealthReporter::class)->summary()['stale']);
    }

    public function test_clear_then_normal_reads_all_systems_normal(): void
    {
        // P9A-QA-1: --clear must drop the scenario's provider windows, or Pathao stays degraded after switching to normal.
        $this->staffUser(PlatformRole::SuperAdmin);
        $this->artisan('health:fake', ['--scenario' => 'degraded', '--days' => 1, '--hold' => true])->assertSuccessful();
        $this->artisan('health:fake', ['--clear' => true])->assertSuccessful();
        $this->artisan('health:fake', ['--scenario' => 'normal', '--days' => 1, '--hold' => true])->assertSuccessful();
        $this->travel(1)->minutes();
        $this->artisan('health:check')->assertSuccessful();
        $summary = app(HealthReporter::class)->summary();
        $this->assertSame('operational', $summary['overall_status'], json_encode($summary['worst']));
    }

    public function test_outage_scenario_fires_provider_down(): void
    {
        $this->artisan('health:fake', ['--scenario' => 'outage', '--days' => 1])->assertSuccessful();
        $this->assertSame('down', $this->obsState()->current()['bkash']['status']);
        $this->assertSame('down', app(HealthReporter::class)->summary()['overall_status']);
        $this->assertTrue(ObservabilityDb::query(Incident::class)->where('alert_rule', 'provider_down')->where('alert_component', 'bkash')->exists());
        $this->artisan('health:fake', ['--scenario' => 'chaos'])->assertFailed();
    }

    public function test_refused_in_production(): void
    {
        $this->app['env'] = 'production';
        $this->artisan('health:fake', ['--scenario' => 'normal'])->assertFailed();
        $this->assertSame(0, ObservabilityDb::query(HealthSample::class)->count());
        $this->assertNull(app(FakeScenarios::class)->held());
        $this->assertThrows(fn () => app(FakeScenarios::class)->hold('normal'), RuntimeException::class);
    }

    public function test_production_boot_refusals(): void
    {
        $this->app['env'] = 'production';
        File::put(FakeScenarios::holdPath(), 'normal');
        $this->assertThrows(fn () => ObservabilityServiceProvider::assertSafeConfiguration($this->app), RuntimeException::class, 'health:fake hold flag');
        File::delete(FakeScenarios::holdPath());

        config(['observability.metrics_token' => 'too-short']);
        $this->assertThrows(fn () => ObservabilityServiceProvider::assertSafeConfiguration($this->app), RuntimeException::class, 'METRICS_TOKEN');
        config(['observability.metrics_token' => str_repeat('k', 32)]);
        ObservabilityServiceProvider::assertSafeConfiguration($this->app);
        config(['observability.metrics_token' => '']);
        ObservabilityServiceProvider::assertSafeConfiguration($this->app);
        $this->assertTrue(true);
    }
}
