<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Admin\Authorization\PlatformPermission;
use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Identity\Support\SessionSurface;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\Route as Router;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9A §2, §10.1, S354: every observability route × SA / BI / SU / RO + merchant session + impersonation session
 * + guest. Reads need `view_system_health` (every role), writes `manage_incidents` (SA, SU). The admin stack never
 * reads X-Tenant-Id.
 */
#[Group('observability')]
#[Group('incidents')]
#[Group('security')]
class ObservabilityPermissionTest extends TestCase
{
    use PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Mail::fake();
        config(['admin.ip_allowlist' => []]);
    }

    public function test_the_two_permissions_per_role(): void
    {
        foreach (PlatformRole::cases() as $role) {
            $this->assertTrue($role->can(PlatformPermission::ViewSystemHealth), $role->value);
        }
        $this->assertSame(['super_admin', 'support'], array_values(array_map(fn (PlatformRole $r) => $r->value,
            array_filter(PlatformRole::cases(), fn (PlatformRole $r) => $r->can(PlatformPermission::ManageIncidents)))));
    }

    public function test_routes_carry_the_right_permission(): void
    {
        $expected = [
            'GET api/v1/admin/health' => 'view_system_health',
            'GET api/v1/admin/health/summary' => 'view_system_health',
            'GET api/v1/admin/incidents' => 'view_system_health',
            'GET api/v1/admin/incidents/{incident}' => 'view_system_health',
            'GET api/v1/admin/incidents/{incident}/metrics' => 'view_system_health',
            'GET api/v1/admin/incidents/owners' => 'manage_incidents',
            'POST api/v1/admin/incidents' => 'manage_incidents',
            'PATCH api/v1/admin/incidents/{incident}' => 'manage_incidents',
            'POST api/v1/admin/incidents/{incident}/updates' => 'manage_incidents',
            'POST api/v1/admin/incidents/{incident}/notes' => 'manage_incidents',
            'POST api/v1/admin/incidents/{incident}/resolve' => 'manage_incidents',
        ];
        $found = [];
        foreach (Router::getRoutes()->getRoutes() as $route) {
            if (! preg_match('#^api/v1/admin/(health|incidents)#', $route->uri())) {
                continue;
            }
            foreach (array_diff($route->methods(), ['HEAD']) as $method) {
                $perm = null;
                foreach ($route->gatherMiddleware() as $m) {
                    if (is_string($m) && str_starts_with($m, 'platform.can:')) {
                        $perm = substr($m, 13);
                    }
                }
                $found["{$method} {$route->uri()}"] = $perm;
                $this->assertContains('throttle:admin', $route->gatherMiddleware());
                if ($perm === 'view_system_health') {
                    $this->assertContains('throttle:admin-health', $route->gatherMiddleware());
                }
                if ($method !== 'GET') {
                    $this->assertContains('throttle:admin-incident-write', $route->gatherMiddleware());
                }
            }
        }
        ksort($expected);
        ksort($found);
        $this->assertSame($expected, $found);
    }

    public function test_role_matrix_on_every_route(): void
    {
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $this->asAdminSurface()->withHeaders($this->adminHeaders($sa))->postJson('/api/v1/admin/incidents', [
            'title' => 'Matrix incident', 'severity' => 'sev3', 'components' => ['api'], 'status' => 'investigating', 'body' => 'Matrix check incident body.',
        ])->assertCreated();
        $incident = ObservabilityDb::query(Incident::class)->sole();
        $id = $incident->id;
        $writes = [
            ['POST', '/api/v1/admin/incidents', ['title' => 'Another incident', 'severity' => 'sev3', 'components' => ['api'], 'status' => 'investigating', 'body' => 'Another body text.'], 201],
            ['PATCH', "/api/v1/admin/incidents/{$id}", ['revision' => 999, 'title' => 'Renamed incident'], 409],
            ['POST', "/api/v1/admin/incidents/{$id}/updates", ['revision' => 999, 'status' => null, 'body' => 'Update body text.'], 409],
            ['POST', "/api/v1/admin/incidents/{$id}/notes", ['body' => 'A note.'], 200],
            ['POST', "/api/v1/admin/incidents/{$id}/resolve", ['revision' => 999, 'impact_ended_at' => now()->toIso8601ZuluString(), 'cause' => 'unknown', 'summary' => 'Matrix resolve.'], 409],
            ['GET', '/api/v1/admin/incidents/owners', [], 200],
        ];
        $reads = ['/api/v1/admin/health', '/api/v1/admin/health/summary', '/api/v1/admin/incidents', "/api/v1/admin/incidents/{$id}", "/api/v1/admin/incidents/{$id}/metrics"];

        foreach (PlatformRole::cases() as $role) {
            $user = $this->staffUser($role);
            foreach ($reads as $uri) {
                $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson($uri)->assertOk();
            }
            foreach ($writes as [$method, $uri, $body, $allowed]) {
                $response = $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->json($method, $uri, $body);
                $role->can(PlatformPermission::ManageIncidents)
                    ? $response->assertStatus($allowed)
                    : $response->assertForbidden()->assertJsonPath('error.code', 'forbidden');
            }
        }

        foreach ([
            'merchant' => [User::factory()->create(), SessionSurface::MERCHANT],
            'merchant session of a super admin' => [$sa, SessionSurface::MERCHANT],
            'impersonation session' => [$sa, SessionSurface::IMPERSONATION],
        ] as $case => [$user, $surface]) {
            foreach ([...array_map(fn ($u) => ['GET', $u, []], $reads), ...$writes] as [$method, $uri, $body]) {
                $this->asAdminSurface($surface)->flushHeaders()->withHeaders($this->adminHeaders($user))->json($method, $uri, $body)
                    ->assertForbidden();
            }
        }
        $this->flushSession();
        $this->app['auth']->forgetGuards();
        foreach ($reads as $uri) {
            $this->flushHeaders()->withHeaders(['Referer' => self::ADMIN_ORIGIN.'/'])->getJson($uri)->assertUnauthorized();
        }
        $this->assertSame(1, ObservabilityDb::query(Incident::class)->where('status', '<>', 'resolved')->where('title', 'Matrix incident')->count());
    }
}
