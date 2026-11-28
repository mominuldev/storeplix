<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Observability\Incidents\Mail\IncidentMail;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Tenancy\Models\AuditLog;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9A §7, P9A-26 – P9A-28, P9A-31, S355, S356: open / edit / update / note / resolve, validation, status moves
 * with timestamps, `incident_conflict`, `incident_resolved`, notes after resolve, owner rules, impact bounds, audit
 * rows (no bodies), on-call mail recipients and fallback, list filters + cursor + meta, metrics, limiter.
 */
#[Group('incidents')]
#[Group('observability')]
class IncidentsApiTest extends TestCase
{
    use ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    private User $support;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['admin.ip_allowlist' => [], 'observability.oncall_emails' => ['oncall@storeplix.test', 'ops@storeplix.test'], 'support.team_email' => 'support@storeplix.test']);
        $this->support = $this->staffUser(PlatformRole::Support, ['name' => 'Sadia Support']);
    }

    private function as(User $user): static
    {
        return $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user));
    }

    private function open(array $overrides = [], ?User $as = null): TestResponse
    {
        return $this->as($as ?? $this->support)->postJson('/api/v1/admin/incidents', $overrides + [
            'title' => 'Pathao bookings failing',
            'severity' => 'sev2',
            'components' => ['pathao', 'queue:default'],
            'status' => 'investigating',
            'body' => 'Bookings to Pathao fail with 502 for most shops.',
        ]);
    }

    public function test_open_incident(): void
    {
        $r = $this->open()->assertCreated()
            ->assertJsonPath('data.status', 'investigating')->assertJsonPath('data.source', 'manual')
            ->assertJsonPath('data.owner.id', $this->support->id)->assertJsonPath('data.opened_by.id', $this->support->id)
            ->assertJsonPath('data.components.0.key', 'pathao')->assertJsonPath('data.components.1.name', 'Queue · default')
            ->assertJsonPath('data.revision', 1)->assertJsonPath('data.alert_rule', null)
            ->assertJsonPath('data.updates.0.kind', 'status_change')->assertJsonPath('data.updates.0.author.platform_role', 'support')
            ->assertJsonPath('data.steps.0.status', 'investigating')->assertJsonPath('data.steps.0.by.id', $this->support->id)
            ->assertJsonPath('data.steps.1.reached_at', null)
            ->assertJsonPath('data.can', ['update' => true, 'resolve' => true, 'note' => true, 'edit' => true])
            ->assertJsonPath('data.last_update', 'Bookings to Pathao fail with 502 for most shops.');
        $this->assertNull($r->json('data.identified_at'));
        $number = (int) $r->json('data.number');
        $this->assertSame('INC-'.str_pad((string) $number, 4, '0', STR_PAD_LEFT), $r->json('data.reference'));

        $this->open(['status' => 'identified', 'title' => 'Second incident'])->assertCreated()
            ->assertJsonPath('data.number', $number + 1)->assertJsonPath('data.steps.0.reached_at', null)
            ->assertJsonPath('data.steps.1.status', 'identified');
        $this->assertNotNull(ObservabilityDb::query(Incident::class)->where('number', $number + 1)->value('identified_at'));

        Mail::assertQueued(IncidentMail::class, 2);
        Mail::assertQueued(IncidentMail::class, fn (IncidentMail $m) => $m->hasTo('oncall@storeplix.test') && $m->hasTo('ops@storeplix.test')
            && $m->event === 'opened' && $m->reference === $r->json('data.reference') && $m->queue === 'notifications');
        $audit = $this->platformQuery(AuditLog::class)->where('action', 'incident.opened')->orderBy('id')->first();
        $this->assertSame(['platform_user', $this->support->id, null], [$audit->actor_type, $audit->actor_id, $audit->tenant_id]);
        $this->assertSame(['number' => $number, 'severity' => 'sev2', 'status' => 'investigating', 'components' => ['pathao', 'queue:default'], 'platform_role' => 'support'], $audit->meta);
        $this->assertSame('incident', $audit->subject_type);
    }

    public function test_open_validation(): void
    {
        foreach ([
            ['title' => 'abc'], ['title' => str_repeat('x', 121)], ['severity' => 'sev4'], ['components' => []], ['components' => ['pathao', 'pathao']],
            ['components' => ['nope']], ['components' => array_fill(0, 21, 'api')], ['components' => 'api'], ['status' => 'monitoring'],
            ['status' => 'resolved'], ['body' => 'too short'], ['body' => str_repeat('b', 5001)],
        ] as $bad) {
            $this->open($bad)->assertStatus(422)->assertJsonPath('error.code', 'validation_failed');
        }
        $this->assertSame(0, ObservabilityDb::query(Incident::class)->count());
        $this->open(['components' => ['gotenberg', 'queue:webhooks-out', 'anthropic'], 'body' => '<script>alert(1)</script> plain'])->assertCreated()
            ->assertJsonPath('data.updates.0.body', '<script>alert(1)</script> plain');
    }

    public function test_updates_move_status_back_and_forth_with_timestamps_and_revision(): void
    {
        $id = $this->open()->json('data.id');
        $post = fn (int $rev, ?string $status, string $body = 'An update about the incident.') => $this->as($this->support)
            ->postJson("/api/v1/admin/incidents/{$id}/updates", ['revision' => $rev, 'status' => $status, 'body' => $body]);

        $post(1, null)->assertOk()->assertJsonPath('data.updates.1.kind', 'update')->assertJsonPath('data.updates.1.status', 'investigating')->assertJsonPath('data.revision', 2);
        $post(2, 'investigating')->assertOk()->assertJsonPath('data.updates.2.kind', 'update');
        $r = $post(3, 'monitoring')->assertOk()->assertJsonPath('data.status', 'monitoring')->assertJsonPath('data.updates.3.kind', 'status_change');
        $this->assertNull($r->json('data.identified_at'), 'identified skipped');
        $this->assertNotNull($r->json('data.monitoring_at'));
        $r = $post(4, 'identified')->assertOk()->assertJsonPath('data.status', 'identified');
        $this->assertNotNull($r->json('data.identified_at'));
        $this->assertNull($r->json('data.monitoring_at'), 'moving back clears the later timestamps');
        $this->assertIsInt($r->json('data.time_to_identify_seconds'));
        $r = $post(5, 'investigating')->assertOk();
        $this->assertNull($r->json('data.identified_at'));
        $this->assertNotNull($r->json('data.steps.0.reached_at'));

        $post(5, 'monitoring')->assertStatus(409)->assertJsonPath('error.code', 'incident_conflict');
        $post(6, 'resolved')->assertStatus(422);
        $post(6, null, 'short')->assertStatus(422);
        $this->assertSame(5, $this->platformQuery(AuditLog::class)->where('action', 'incident.update_posted')->count());
        foreach ($this->platformQuery(AuditLog::class)->where('action', 'like', 'incident.%')->get() as $row) {
            $this->assertStringNotContainsString('An update about', json_encode($row->meta) ?: '');
        }
    }

    public function test_resolve_is_final_notes_still_allowed(): void
    {
        $open = $this->open()->json('data');
        $id = $open['id'];
        $started = CarbonImmutable::parse($open['started_at']);
        $resolve = fn (array $body) => $this->as($this->support)->postJson("/api/v1/admin/incidents/{$id}/resolve", $body + [
            'revision' => 1, 'cause' => 'provider', 'summary' => 'Pathao fixed their gateway; bookings recovered.',
        ]);

        $resolve(['impact_ended_at' => $started->subMinute()->toIso8601ZuluString()])->assertStatus(422)->assertJsonPath('error.code', 'validation_failed')
            ->assertJsonValidationErrors('impact_ended_at', 'error.details');
        $resolve(['impact_ended_at' => CarbonImmutable::now()->addHour()->toIso8601ZuluString()])->assertStatus(422);
        $resolve(['impact_ended_at' => $started->toIso8601ZuluString(), 'cause' => 'aliens'])->assertStatus(422);
        $r = $resolve(['impact_ended_at' => $started->toIso8601ZuluString()])->assertOk()
            ->assertJsonPath('data.status', 'resolved')->assertJsonPath('data.cause', 'provider')
            ->assertJsonPath('data.resolution_summary', 'Pathao fixed their gateway; bookings recovered.')
            ->assertJsonPath('data.can', ['update' => false, 'resolve' => false, 'note' => true, 'edit' => false])
            ->assertJsonPath('data.steps.3.by.id', $this->support->id);
        $this->assertSame(0, $r->json('data.duration_seconds'));
        Mail::assertQueued(IncidentMail::class, fn (IncidentMail $m) => $m->event === 'resolved');

        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$id}/updates", ['revision' => 2, 'status' => null, 'body' => 'Late update here.'])
            ->assertStatus(409)->assertJsonPath('error.code', 'incident_resolved');
        $this->as($this->support)->patchJson("/api/v1/admin/incidents/{$id}", ['revision' => 2, 'title' => 'New title'])
            ->assertStatus(409)->assertJsonPath('error.code', 'incident_resolved');
        $resolve(['impact_ended_at' => $started->toIso8601ZuluString(), 'revision' => 2])->assertStatus(409)->assertJsonPath('error.code', 'incident_resolved');

        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$id}/notes", ['body' => 'x'])->assertOk()
            ->assertJsonPath('data.updates.2.kind', 'note')->assertJsonPath('data.updates.2.status', 'resolved')->assertJsonPath('data.revision', 2);
        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$id}/notes", ['body' => ''])->assertStatus(422);
        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$id}/notes", ['body' => str_repeat('n', 5001)])->assertStatus(422);
        $this->assertSame(1, $this->platformQuery(AuditLog::class)->where('action', 'incident.resolved')->count());
        $this->assertSame(1, $this->platformQuery(AuditLog::class)->where('action', 'incident.note_added')->count());
    }

    public function test_resolve_accepts_impact_end_in_the_start_minute_and_clamps_it(): void
    {
        // P9A-QA-2: the dialog has minute precision, so "now" in the start minute floors to before started_at.
        $this->travelTo(CarbonImmutable::parse('2026-12-01T10:15:40Z'));
        $open = $this->open()->json('data');
        $this->travel(5)->seconds();
        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$open['id']}/resolve", [
            'revision' => 1, 'impact_ended_at' => '2026-12-01T10:15:00Z', 'cause' => 'unknown', 'summary' => 'Opened by mistake, closing right away.',
        ])->assertOk()->assertJsonPath('data.status', 'resolved')->assertJsonPath('data.impact_ended_at', $open['started_at']);
        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$this->open()->json('data.id')}/resolve", [
            'revision' => 1, 'impact_ended_at' => '2026-12-01T10:14:59Z', 'cause' => 'unknown', 'summary' => 'Before the start minute is still refused.',
        ])->assertStatus(422)->assertJsonValidationErrors('impact_ended_at', 'error.details');
    }

    public function test_edit_details_and_owner_rules(): void
    {
        $id = $this->open()->json('data.id');
        $sa = $this->staffUser(PlatformRole::SuperAdmin, ['name' => 'Arif Admin']);
        $billing = $this->staffUser(PlatformRole::Billing);
        $disabled = $this->staffUser(PlatformRole::Support, ['platform_disabled_at' => now()]);
        $merchant = User::factory()->create();
        $patch = fn (array $body) => $this->as($this->support)->patchJson("/api/v1/admin/incidents/{$id}", $body);

        foreach ([$billing->id, $disabled->id, $merchant->id, strtolower((string) Str::ulid())] as $owner) {
            $patch(['revision' => 1, 'owner_id' => $owner])->assertStatus(422)->assertJsonPath('error.code', 'incident_owner_invalid');
        }
        $patch(['revision' => 1, 'owner_id' => 'not-a-ulid'])->assertStatus(422)->assertJsonPath('error.code', 'validation_failed');
        $patch(['revision' => 1, 'title' => 'Pathao + RedX bookings failing', 'severity' => 'sev1', 'components' => ['pathao', 'redx'], 'owner_id' => $sa->id])
            ->assertOk()->assertJsonPath('data.owner.id', $sa->id)->assertJsonPath('data.severity', 'sev1')->assertJsonPath('data.revision', 2)
            ->assertJsonCount(1, 'data.updates');
        $audit = $this->platformQuery(AuditLog::class)->where('action', 'incident.details_updated')->sole();
        $this->assertSame(['title', 'severity', 'components', 'owner'], $audit->meta['changed']);
        $patch(['revision' => 1, 'title' => 'Stale edit attempt'])->assertStatus(409)->assertJsonPath('error.code', 'incident_conflict');
        $patch(['revision' => 2, 'owner_id' => null])->assertOk()->assertJsonPath('data.owner', null);
        $patch(['revision' => 3, 'title' => 'Pathao + RedX bookings failing'])->assertOk()->assertJsonPath('data.revision', 3); // nothing changed
        $patch(['title' => 'No revision given'])->assertStatus(422);

        $owners = $this->as($this->support)->getJson('/api/v1/admin/incidents/owners')->assertOk()->json('data');
        $this->assertSame($this->support->id, $owners[0]['user']['id']);
        $this->assertTrue($owners[0]['is_you']);
        $ids = array_column(array_column($owners, 'user'), 'id');
        $this->assertContains($sa->id, $ids);
        $this->assertNotContains($billing->id, $ids);
        $this->assertNotContains($disabled->id, $ids);
    }

    public function test_mail_falls_back_to_the_support_team_then_nobody(): void
    {
        config(['observability.oncall_emails' => []]);
        $this->open()->assertCreated();
        Mail::assertQueued(IncidentMail::class, fn (IncidentMail $m) => $m->hasTo('support@storeplix.test'));
        config(['support.team_email' => null]);
        $this->open(['title' => 'Nobody gets this one'])->assertCreated();
        Mail::assertQueued(IncidentMail::class, 1);
    }

    public function test_list_filters_cursor_and_meta(): void
    {
        $ids = [];
        foreach (['sev1', 'sev2', 'sev3', 'sev2'] as $i => $severity) {
            $this->travel(1)->minutes();
            $ids[] = $this->open(['title' => "Incident number {$i}", 'severity' => $severity])->json('data.id');
        }
        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$ids[0]}/resolve", ['revision' => 1, 'impact_ended_at' => now()->subSecond()->toIso8601ZuluString(),
            'cause' => 'unknown', 'summary' => 'It went away on its own.'])->assertOk();
        $ro = $this->staffUser(PlatformRole::ReadOnly);

        $all = $this->as($ro)->getJson('/api/v1/admin/incidents')->assertOk()
            ->assertJsonPath('meta.counts', ['all' => 4, 'ongoing' => 3, 'resolved' => 1])
            ->assertJsonPath('meta.severity_counts', ['sev1' => 1, 'sev2' => 2, 'sev3' => 1])
            ->assertJsonPath('meta.stats.ongoing', 3)->assertJsonPath('meta.stats.incidents_30d', 4)
            ->assertJsonPath('meta.stats.incidents_30d_by_severity', ['sev1' => 1, 'sev2' => 2, 'sev3' => 1])
            ->assertJsonPath('meta.per_page', 25)->assertJsonPath('meta.next_cursor', null);
        $this->assertSame(array_reverse($ids), array_column($all->json('data'), 'id'), 'newest started first');
        $this->assertIsInt($all->json('meta.stats.mean_time_to_resolve_seconds_30d'));

        $this->as($ro)->getJson('/api/v1/admin/incidents?filter[status]=ongoing')->assertOk()->assertJsonCount(3, 'data');
        $this->as($ro)->getJson('/api/v1/admin/incidents?filter[status]=resolved')->assertOk()->assertJsonCount(1, 'data')->assertJsonPath('data.0.id', $ids[0]);
        $this->as($ro)->getJson('/api/v1/admin/incidents?filter[severity]=sev2')->assertOk()->assertJsonCount(2, 'data')
            ->assertJsonPath('meta.counts', ['all' => 2, 'ongoing' => 2, 'resolved' => 0]);
        $page = $this->as($ro)->getJson('/api/v1/admin/incidents?per_page=3')->assertOk()->assertJsonCount(3, 'data');
        $next = $page->json('meta.next_cursor');
        $this->assertNotNull($next);
        $this->as($ro)->getJson('/api/v1/admin/incidents?per_page=3&cursor='.urlencode($next))->assertOk()->assertJsonCount(1, 'data')->assertJsonPath('data.0.id', $ids[0]);
        foreach (['filter[status]=all', 'filter[severity]=sev9', 'per_page=101', 'filter[other]=x'] as $bad) {
            $this->as($ro)->getJson('/api/v1/admin/incidents?'.$bad)->assertStatus(422);
        }
    }

    public function test_detail_metrics_and_404s(): void
    {
        $id = $this->open(['components' => ['queue:sms', 'api']])->json('data.id');
        $ro = $this->staffUser(PlatformRole::ReadOnly);
        $this->as($ro)->getJson("/api/v1/admin/incidents/{$id}")->assertOk()
            ->assertJsonPath('data.can', ['update' => false, 'resolve' => false, 'note' => false, 'edit' => false]);
        $m = $this->as($ro)->getJson("/api/v1/admin/incidents/{$id}/metrics")->assertOk()
            ->assertJsonPath('data.component', ['key' => 'api', 'name' => 'API'])
            ->assertJsonCount(72, 'data.points')->assertJsonPath('data.p95_threshold_ms', 500);
        $this->assertEquals(1, $m->json('data.error_rate_threshold_percent'));
        $other = $this->open(['components' => ['queue:sms', 'postgres']])->json('data.id');
        $this->as($ro)->getJson("/api/v1/admin/incidents/{$other}/metrics")->assertOk()->assertJsonPath('data.component', null)->assertJsonPath('data.points', []);

        $this->as($ro)->getJson('/api/v1/admin/incidents/'.strtolower((string) Str::ulid()))->assertNotFound()->assertJsonPath('error.code', 'not_found');
        $this->as($ro)->getJson('/api/v1/admin/incidents/not-an-id')->assertNotFound();
        $this->as($this->support)->postJson('/api/v1/admin/incidents/'.strtolower((string) Str::ulid()).'/notes', ['body' => 'hello'])->assertNotFound();
    }

    public function test_write_limiter(): void
    {
        $id = $this->open()->json('data.id');
        for ($i = 0; $i < 29; $i++) {
            $this->as($this->support)->postJson("/api/v1/admin/incidents/{$id}/notes", ['body' => "note {$i}"])->assertOk();
        }
        $this->as($this->support)->postJson("/api/v1/admin/incidents/{$id}/notes", ['body' => 'one too many'])->assertStatus(429)->assertJsonPath('error.code', 'rate_limited');
    }
}
