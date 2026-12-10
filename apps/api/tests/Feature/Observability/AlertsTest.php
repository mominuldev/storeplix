<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Observability\Alerts\AlertEvaluator;
use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Observability\Incidents\IncidentService;
use App\Domain\Observability\Incidents\Mail\IncidentMail;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\Incidents\Models\IncidentUpdate;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Tenancy\Models\AuditLog;
use App\Support\Observability\Keys;
use App\Support\Observability\Metrics\MetricsRegistry;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Mail;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\ForksRaces;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9A §6, P9A-23 – P9A-25: every rule ok / firing / no_data; the evaluator opens one incident per rule +
 * component (Postgres race: two evaluators → one incident), posts "cleared" / "firing again", never resolves, opens a
 * new incident after a resolve while still firing, records a scheduler gap; mail + audit for system-opened incidents.
 */
#[Group('observability')]
#[Group('incidents')]
class AlertsTest extends TestCase
{
    use ForksRaces, ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['observability.oncall_emails' => ['oncall@storeplix.test']]);
    }

    private function http(int $requests, int $errors, float $seconds = 0.05): void
    {
        $registry = app(MetricsRegistry::class);
        for ($i = 0; $i < $requests; $i++) {
            $registry->recordHttp('orders.index', 'GET', $i < $errors ? 500 : 200, $seconds);
        }
    }

    /** @return array<string, array{state: string, components: array<string, string>}> */
    private function rules(): array
    {
        return app(AlertRules::class)->compute();
    }

    public function test_every_rule_ok_firing_and_no_data(): void
    {
        $r = $this->rules();
        $this->assertSame('ok', $r['api_5xx_rate']['state']);
        $this->assertSame('ok', $r['api_p95_latency']['state']);
        $this->assertSame('no_data', $r['queue_wait']['state']);
        $this->assertSame('no_data', $r['db_cpu']['state'], 'no OBSERVABILITY_PROMETHEUS_URL');
        $this->assertSame('no_data', $r['redis_memory']['state']);
        $this->assertSame('no_data', $r['scheduler_heartbeat']['state']);
        $this->assertSame('ok', $r['provider_down']['state']);

        $this->http(99, 50);
        $this->assertSame('ok', $this->rules()['api_5xx_rate']['state'], 'needs ≥ 100 requests');
        $this->http(1, 0);
        $fired = $this->rules()['api_5xx_rate'];
        $this->assertSame('firing', $fired['state']);
        $this->assertSame('API 5xx rate 50 % over 5 min (threshold 1 %)', $fired['components']['api']);

        $this->http(200, 0, 0.8);
        $this->assertSame('firing', $this->rules()['api_p95_latency']['state']);

        $this->obsState()->putQueues(['checked_at' => now()->toIso8601ZuluString(), 'queues' => ['sms' => ['jobs' => 4, 'oldest_job_age_seconds' => 301], 'default' => ['jobs' => 1, 'oldest_job_age_seconds' => 299]]]);
        $this->assertSame(['queue:sms'], array_keys($this->rules()['queue_wait']['components']));

        config(['observability.probes.prometheus_url' => 'http://prometheus.internal:9090']);
        Http::fake(['prometheus.internal:9090/*' => Http::sequence()
            ->push(['data' => ['result' => [['value' => [1, '91.5']]]]])
            ->push(['data' => ['result' => [['value' => [1, '12']]]]])
            ->push([], 500)]);
        $this->assertSame(['postgres'], array_keys($this->rules()['db_cpu']['components']));
        $this->assertSame('ok', $this->rules()['db_cpu']['state']);
        $this->assertSame('no_data', $this->rules()['db_cpu']['state']);

        $this->obsState()->write(['redis' => ['status' => 'degraded', 'reason' => null, 'metrics' => ['memory_ratio' => 0.9]],
            'bkash' => ['status' => 'down', 'reason' => 'Errors on 80 % of calls', 'metrics' => []]], CarbonImmutable::now());
        $this->assertSame('firing', $this->rules()['redis_memory']['state']);
        $this->assertSame(['bkash'], array_keys($this->rules()['provider_down']['components']));

        $this->obsState()->beat(CarbonImmutable::now()->subSeconds(60));
        $this->assertSame('ok', $this->rules()['scheduler_heartbeat']['state']);
        $this->obsState()->beat(CarbonImmutable::now()->subSeconds(200));
        $this->assertSame('firing', $this->rules()['scheduler_heartbeat']['state']);
    }

    private function openAlertIncidents(string $rule): Collection
    {
        return ObservabilityDb::query(Incident::class)->where('alert_rule', $rule)->orderBy('number')->get();
    }

    public function test_evaluator_opens_once_annotates_clears_and_refires_and_never_resolves(): void
    {
        // Frozen: the clear step forgets only the current minute's window, which flaked across hh:mm:00.
        $this->freezeSecond();
        $evaluator = app(AlertEvaluator::class);
        $this->http(200, 20);
        $evaluator->run();
        $evaluator->run();
        $incidents = $this->openAlertIncidents('api_5xx_rate');
        $this->assertCount(1, $incidents);
        $incident = $incidents->first();
        $this->assertSame(['alert', 'sev1', 'investigating', 'api', null, null], [$incident->source, $incident->severity, $incident->status, $incident->alert_component, $incident->opened_by, $incident->owner_id]);
        $first = ObservabilityDb::query(IncidentUpdate::class)->where('incident_id', $incident->id)->sole();
        $this->assertSame(['status_change', null], [$first->kind, $first->author_id]);
        $this->assertStringContainsString('API 5xx rate 10 % over 5 min (threshold 1 %)', $first->body);
        Mail::assertQueued(IncidentMail::class, fn (IncidentMail $m) => $m->event === 'opened' && $m->hasTo('oncall@storeplix.test'));
        $audit = $this->platformQuery(AuditLog::class)->where('action', 'incident.opened')->sole();
        $this->assertSame(['system', null, null], [$audit->actor_type, $audit->actor_id, $audit->tenant_id]);
        $this->assertSame($incident->number, $audit->meta['number']);
        $this->assertArrayNotHasKey('body', $audit->meta);

        // clears: windows expire → "Alert cleared"
        $this->obsStore()->forget(Keys::httpWindow(CarbonImmutable::now()));
        $evaluator->run();
        $incident->refresh();
        $this->assertNotNull($incident->alert_cleared_at);
        $this->assertSame('investigating', $incident->status, 'never auto-resolves');
        $this->assertStringStartsWith('Alert cleared at', ObservabilityDb::query(IncidentUpdate::class)->where('incident_id', $incident->id)->orderByDesc('created_at')->orderByDesc('id')->first()->body);

        // refires on the same open incident
        $this->http(200, 20);
        $evaluator->run();
        $incident->refresh();
        $this->assertNull($incident->alert_cleared_at);
        $this->assertCount(1, $this->openAlertIncidents('api_5xx_rate'));
        $this->assertSame(3, ObservabilityDb::query(IncidentUpdate::class)->where('incident_id', $incident->id)->count());

        // resolved while still firing → the next evaluation opens a new incident
        $staff = $this->staffUser(PlatformRole::Support);
        app(IncidentService::class)->resolve($incident, $incident->revision, CarbonImmutable::now(), 'code_or_deploy', 'Rolled back the deploy.', $staff);
        $evaluator->run();
        $all = $this->openAlertIncidents('api_5xx_rate');
        $this->assertCount(2, $all);
        $this->assertSame(['resolved', 'investigating'], $all->pluck('status')->all());
        $this->assertSame(1, $all->where('status', '<>', 'resolved')->count());
    }

    public function test_scheduler_gap_opens_and_immediately_clears(): void
    {
        $this->freezeSecond();
        $evaluator = app(AlertEvaluator::class);
        $evaluator->run(CarbonImmutable::now()->subMinutes(10));
        $evaluator->run();
        $incident = $this->openAlertIncidents('scheduler_heartbeat')->sole();
        $this->assertSame('scheduler', $incident->alert_component);
        $this->assertNotNull($incident->alert_cleared_at);
        $this->assertSame(CarbonImmutable::now()->subMinutes(10)->getTimestamp(), $incident->started_at->getTimestamp(), 'started_at = the last run');
        $bodies = ObservabilityDb::query(IncidentUpdate::class)->where('incident_id', $incident->id)->orderBy('created_at')->orderBy('id')->pluck('body')->all();
        $this->assertStringContainsString('Scheduler did not run for 10 min', $bodies[0]);
        $this->assertStringStartsWith('Alert cleared at', end($bodies));

        $evaluator->run(); // no gap now: nothing new
        $this->assertCount(1, $this->openAlertIncidents('scheduler_heartbeat'));
    }

    public function test_alert_states_are_exposed_read_only(): void
    {
        $this->http(200, 20);
        app(AlertEvaluator::class)->run();
        $staff = $this->staffUser(PlatformRole::Billing);
        $rules = $this->asAdminSurface()->withHeaders($this->adminHeaders($staff))->getJson('/api/v1/admin/health')->assertOk()->json('data.alert_rules');
        $byKey = collect($rules)->keyBy('key');
        $this->assertSame('firing', $byKey['api_5xx_rate']['state']);
        $this->assertSame([['key' => 'api', 'name' => 'API']], $byKey['api_5xx_rate']['firing_components']);
        $this->assertSame('no_data', $byKey['db_cpu']['state']);
        $this->assertSame('5xx > 1 % of requests over 5 min', $byKey['api_5xx_rate']['condition']);
        $this->assertNotNull($byKey['api_5xx_rate']['since']);
    }

    /** Postgres race (CI race list): two evaluators at once → exactly one open incident for the rule + component. */
    #[Group('race')]
    public function test_two_evaluators_at_once_open_one_incident(): void
    {
        $this->requirePostgresRace();
        try {
            $results = $this->parallel(4, function (): int {
                $incident = app(IncidentService::class)->openFromAlert('provider_down', 'bkash', 'bKash down: Errors on 80 % of calls', CarbonImmutable::now());

                return $incident === null ? 409 : 201;
            });
            $this->assertSame(1, count(array_filter($results, fn ($r) => $r === 201)), json_encode($results));
            $this->assertSame(1, $this->platformTable('incidents')->where('alert_rule', 'provider_down')->where('alert_component', 'bkash')->count());
        } finally {
            $this->raceCleanup();
        }
    }
}
