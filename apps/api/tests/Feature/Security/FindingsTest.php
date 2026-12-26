<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Security\Findings\Models\SecurityFinding;
use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Mail;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9D P9D-25 (S404): findings import (idempotent by ref, counts only) and the drawer save — every `finding_rule`,
 * 409 on a stale version, SA / BI / SU / RO matrix (accepted_risk SA only), append-only history, audit row with diff.
 */
#[Group('findings')]
#[Group('security')]
class FindingsTest extends TestCase
{
    use PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['admin.ip_allowlist' => []]);
    }

    private function importFile(array $doc): string
    {
        $path = (string) tempnam(sys_get_temp_dir(), 'sp-findings-');
        file_put_contents($path, (string) json_encode($doc));

        return $path;
    }

    /** @return array<string, mixed> */
    private function doc(): array
    {
        return ['pentest' => 'Pentest Jan 2027', 'findings' => [
            ['ref' => 'PT-1', 'title' => 'IDOR on order export', 'area' => 'Merchant API', 'severity' => 'critical', 'cvss' => 9.1,
                'found_on' => '2026-12-01', 'report_ref' => '§4.1', 'description' => 'Secret steps to reproduce'],
            ['title' => 'Missing SameSite', 'area' => 'Admin', 'severity' => 'high', 'found_on' => '2026-12-01', 'report_ref' => '§4.2',
                'description' => 'Details'],
            ['title' => 'Banner', 'area' => 'Infra', 'severity' => 'info', 'found_on' => '2026-12-01', 'report_ref' => '§4.3', 'description' => 'x'],
        ]];
    }

    private function seedFindings(): SecurityFinding
    {
        $this->artisan('security:findings-import', ['file' => $this->importFile($this->doc())])->assertSuccessful();

        return SecurityDb::query(SecurityFinding::class)->where('ref', 'PT-1')->firstOrFail();
    }

    /** @param array<string, mixed> $body */
    private function patchFinding(User $user, SecurityFinding $f, array $body): TestResponse
    {
        return $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))
            ->patchJson("/api/v1/admin/security/findings/{$f->id}", $body + ['version' => $f->refresh()->version]);
    }

    public function test_import_is_idempotent_prints_counts_and_audits(): void
    {
        $file = $this->importFile($this->doc());
        $this->artisan('security:findings-import', ['file' => $file])
            ->expectsOutput('Imported 3, unchanged 0.')->doesntExpectOutputToContain('IDOR')->assertSuccessful();
        $this->artisan('security:findings-import', ['file' => $file])->expectsOutput('Imported 0, unchanged 3.')->assertSuccessful();

        $this->assertSame(['PT-1', 'PT-2', 'PT-3'], SecurityDb::query(SecurityFinding::class)->orderBy('ref_number')->pluck('ref')->all());
        $pt1 = SecurityDb::query(SecurityFinding::class)->where('ref', 'PT-1')->first();
        $this->assertSame('2026-12-04', $pt1->due_on->toDateString(), 'critical SLA 3 days');
        $this->assertNull(SecurityDb::query(SecurityFinding::class)->where('ref', 'PT-3')->first()->due_on, 'info has no SLA');
        $this->assertSame(3, $this->platformTable('security_finding_events')->where('kind', 'imported')->count());
        $audit = $this->platformTable('audit_logs')->where('action', 'security_finding.imported')->get();
        $this->assertCount(3, $audit);
        $this->assertNull($audit[0]->tenant_id);
        $this->assertSame('system', $audit[0]->actor_type);

        // invalid → nothing imported, field names only
        $bad = $this->doc();
        $bad['findings'][] = ['title' => 'no severity', 'area' => 'x', 'found_on' => 'yesterday', 'report_ref' => 'r', 'description' => 'd'];
        $bad['findings'][0]['ref'] = 'PT-9';
        $this->artisan('security:findings-import', ['file' => $this->importFile($bad)])
            ->expectsOutputToContain('findings.3.severity')->assertFailed();
        $this->assertSame(3, SecurityDb::query(SecurityFinding::class)->count());

        // a plain list needs --pentest
        $this->artisan('security:findings-import', ['file' => $this->importFile($this->doc()['findings'])])->assertFailed();
        $this->artisan('security:findings-import', ['file' => $this->importFile($this->doc()['findings']), '--pentest' => 'Other'])
            ->expectsOutput('Imported 2, unchanged 1.')->assertSuccessful();
    }

    public function test_note_required_and_read_only_fields(): void
    {
        $f = $this->seedFindings();
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $this->patchFinding($sa, $f, ['status' => 'fixing', 'note' => ' short   '])->assertStatus(422)
            ->assertJsonPath('error.code', 'finding_rule')->assertJsonPath('error.details.rule', 'note_required');
        foreach (['severity' => 'low', 'title' => 'x', 'description' => 'y'] as $field => $value) {
            $this->patchFinding($sa, $f, [$field => $value, 'note' => 'a long enough note'])->assertStatus(422)->assertJsonPath('error.code', 'validation_failed');
        }
        $this->patchFinding($sa, $f, ['owner_id' => $this->staffUser(PlatformRole::Billing)->id, 'note' => 'assigning to billing'])
            ->assertStatus(422)->assertJsonPath('error.code', 'validation_failed');
        $this->assertSame(1, $f->refresh()->version);
    }

    public function test_fixed_requires_passed_retest(): void
    {
        $f = $this->seedFindings();
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $this->patchFinding($sa, $f, ['status' => 'fixed', 'note' => 'fixed in PR #12'])->assertStatus(422)->assertJsonPath('error.details.rule', 'retest_required');
        $this->patchFinding($sa, $f, ['status' => 'fixed', 'note' => 'fixed in PR #12', 'retest' => ['status' => 'passed', 'at' => '2026-12-04']])
            ->assertStatus(422)->assertJsonPath('error.details.rule', 'retest_required');
        // retest stored first, then fixed without repeating it
        $this->patchFinding($sa, $f, ['note' => 'vendor retest passed', 'retest' => ['status' => 'passed', 'at' => '2026-12-04', 'by' => 'Vendor']])->assertOk();
        $this->patchFinding($sa, $f, ['status' => 'fixed', 'linked_fix' => 'PR #12', 'note' => 'fixed in PR #12'])->assertOk()
            ->assertJsonPath('data.status', 'fixed')->assertJsonPath('data.retest', ['status' => 'passed', 'at' => '2026-12-04', 'by' => 'Vendor'])
            ->assertJsonPath('data.version', 3);
    }

    public function test_acceptance_rules_and_super_admin_only(): void
    {
        $f = $this->seedFindings();
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $su = $this->staffUser(PlatformRole::Support);
        $ok = ['status' => 'accepted_risk', 'accepted_reason' => 'Compensating control in place', 'accepted_until' => CarbonImmutable::now()->addDays(30)->toDateString(), 'note' => 'accepting for now'];
        $this->patchFinding($su, $f, $ok)->assertStatus(422)->assertJsonPath('error.details.rule', 'acceptance_forbidden');
        $this->patchFinding($sa, $f, ['accepted_reason' => null] + $ok)->assertStatus(422)->assertJsonPath('error.details.rule', 'acceptance_reason');
        foreach ([CarbonImmutable::now()->toDateString(), CarbonImmutable::now()->addDays(91)->toDateString()] as $until) {
            $this->patchFinding($sa, $f, ['accepted_until' => $until] + $ok)->assertStatus(422)->assertJsonPath('error.details.rule', 'acceptance_expiry');
        }
        $this->patchFinding($sa, $f, ['accepted_until' => CarbonImmutable::now()->addDays(90)->toDateString()] + $ok)->assertOk()->assertJsonPath('data.status', 'accepted_risk');
        // support may still move it on (acceptance cleared)
        $this->patchFinding($su, $f, ['status' => 'open', 'note' => 'reopening after review'])->assertOk()
            ->assertJsonPath('data.accepted_until', null)->assertJsonPath('data.accepted_reason', null);
    }

    public function test_stale_version_conflicts(): void
    {
        $f = $this->seedFindings();
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $this->patchFinding($sa, $f, ['status' => 'fixing', 'note' => 'started on the fix'])->assertOk();
        $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($sa))
            ->patchJson("/api/v1/admin/security/findings/{$f->id}", ['version' => 1, 'note' => 'stale drawer save'])
            ->assertStatus(409)->assertJsonPath('error.code', 'finding_conflict');
    }

    public function test_role_matrix(): void
    {
        $f = $this->seedFindings();
        foreach ([PlatformRole::Billing, PlatformRole::ReadOnly] as $role) {
            $user = $this->staffUser($role);
            $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson('/api/v1/admin/security/findings')->assertForbidden();
            $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson("/api/v1/admin/security/findings/{$f->id}")->assertForbidden();
            $this->patchFinding($user, $f, ['note' => 'should not be allowed'])->assertForbidden();
        }
        foreach ([PlatformRole::SuperAdmin, PlatformRole::Support] as $role) {
            $user = $this->staffUser($role);
            $this->patchFinding($user, $f, ['note' => 'note by '.$role->value])->assertOk();
        }
        $this->assertSame(3, $f->refresh()->version);
    }

    public function test_events_and_audit_row_with_diff(): void
    {
        $f = $this->seedFindings();
        $sa = $this->staffUser(PlatformRole::SuperAdmin, ['name' => 'Rafi Ahmed', 'email' => 'rafi@example.com', 'phone' => '+8801711000000']);
        $owner = $this->staffUser(PlatformRole::Support, ['name' => 'Nadia Support']);
        $this->patchFinding($sa, $f, ['status' => 'fixing', 'owner_id' => $owner->id, 'due_on' => CarbonImmutable::now()->addDays(10)->toDateString(), 'note' => 'Nadia takes this one'])->assertOk()
            ->assertJsonPath('data.owner', ['id' => $owner->id, 'name' => 'Nadia Support'])
            ->assertJsonPath('data.history.1.kind', 'status')
            ->assertJsonPath('data.history.1.actor', ['id' => $sa->id, 'name' => 'Rafi Ahmed']);

        $kinds = $this->platformTable('security_finding_events')->where('finding_id', $f->id)->orderBy('created_at')->orderBy('id')->pluck('kind')->all();
        $this->assertSame(['imported', 'status', 'owner', 'due', 'note'], $kinds);
        $owner = $this->platformTable('security_finding_events')->where('finding_id', $f->id)->where('kind', 'owner')->first();
        $this->assertSame('Nadia Support', $owner->to);

        $audit = $this->platformTable('audit_logs')->where('action', 'security_finding.updated')->sole();
        $this->assertNull($audit->tenant_id);
        $this->assertSame('platform_user', $audit->actor_type);
        $meta = json_decode((string) $audit->meta, true);
        $this->assertSame('PT-1', $meta['ref']);
        $this->assertArrayHasKey('diff', $meta);
        $this->assertStringContainsString('fixing', (string) $audit->meta);
        $this->assertStringNotContainsString('rafi@example.com', (string) $audit->meta);
        $this->assertStringNotContainsString('+8801711000000', (string) $audit->meta);
        $this->assertStringNotContainsString('Nadia takes this one', (string) $audit->meta, 'the note is history, not audit meta');

        // detail
        $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($sa))->getJson("/api/v1/admin/security/findings/{$f->id}")->assertOk()
            ->assertJsonPath('data.ref', 'PT-1')->assertJsonPath('data.cvss', 9.1)->assertJsonPath('data.version', 2)
            ->assertJsonPath('data.overdue', false)->assertJsonPath('data.history.4.note', 'Nadia takes this one');
        $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($sa))->getJson('/api/v1/admin/security/findings/01ARZ3NDEKTSV4RRFFQ69G5FAV')->assertNotFound();
    }

    public function test_list_order_filters_overdue_and_cursor(): void
    {
        $this->seedFindings();
        $this->travelTo(CarbonImmutable::parse('2026-12-20'));
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $get = fn (string $q) => $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($sa))->getJson('/api/v1/admin/security/findings'.$q);
        $res = $get('?per_page=2')->assertOk();
        $this->assertSame(['PT-1', 'PT-2'], array_column($res->json('data'), 'ref'));
        $this->assertTrue($res->json('data.0.overdue'));
        $this->assertSame(['id', 'ref', 'title', 'area', 'severity', 'owner', 'due_on', 'overdue', 'status', 'retest'], array_keys($res->json('data.0')));
        $next = $get('?per_page=2&cursor='.$res->json('meta.next_cursor'))->assertOk();
        $this->assertSame(['PT-3'], array_column($next->json('data'), 'ref'));
        $this->assertNull($next->json('meta.next_cursor'));
        $this->assertSame(['PT-2'], array_column($get('?filter[severity]=high')->json('data'), 'ref'));
        $get('?filter[severity]=severe')->assertStatus(422);
    }
}
