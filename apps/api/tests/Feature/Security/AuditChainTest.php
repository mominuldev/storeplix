<?php

declare(strict_types=1);

namespace Tests\Feature\Security;

use App\Domain\Admin\Audit\Http\AdminAuditExportController;
use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Identity\Support\SessionSurface;
use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Security\AuditChain\AuditAnchors;
use App\Domain\Security\AuditChain\AuditCanonical;
use App\Domain\Security\AuditChain\AuditChainRunner;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\AuditChain\AuditSealer;
use App\Domain\Security\AuditChain\AuditVerifications;
use App\Domain\Security\AuditChain\Models\AuditChainVerification;
use App\Domain\Security\SecurityDb;
use App\Domain\Tenancy\Models\AuditLog;
use App\Domain\Tenancy\Models\Tenant;
use App\Domain\Tenancy\Support\AuditLogger;
use App\Domain\Tenancy\Support\PlatformDb;
use App\Support\Observability\Metrics\MetricsRenderer;
use App\Support\Observability\RequestId;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Context;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9D §4 – §5 (9d-B; S399 – S405, S407, AC 5): canonical v1 (PHP), sealer order and heads, request_id, verifier break
 * reasons on tampered copies, anchors, chain endpoints + permission matrix, AdminAuditEntry chain / changes / filter,
 * CSV export, gauges and alert rules. Runs on sqlite and Postgres (tampering disables the guard trigger on the owner
 * connection inside the test); Postgres-only DDL checks live in AuditChainPostgresTest.
 */
#[Group('auditchain')]
#[Group('security')]
class AuditChainTest extends TestCase
{
    use PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        config(['admin.ip_allowlist' => []]);
        Storage::fake((string) config('storeplix.private_disk', 'local'));
        AuditChainStatus::forgetFacts();
    }

    /** Writes an audit row as the platform jobs do (RLS mode: pgsql_admin, so platform and any tenant row are allowed). */
    private function audit(string $action, mixed $subject = null, array $meta = [], string|false $tenantId = false): AuditLog
    {
        return app(AuditLogger::class)->log($action, $subject, $meta, tenantId: $tenantId, system: true, connection: PlatformDb::connectionName());
    }

    private function owner(): ConnectionInterface
    {
        return $this->rlsActive() ? DB::connection((string) config('tenancy.owner_connection')) : DB::connection();
    }

    /** Runs $fn on the owner connection with the guard trigger off (Postgres), or plainly (sqlite). */
    private function tamper(callable $fn): void
    {
        $db = $this->owner();
        $pg = $db->getDriverName() === 'pgsql';
        if ($pg) {
            $db->statement('ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_guard');
        }
        try {
            $fn($db);
        } finally {
            if ($pg) {
                $db->statement('ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_guard');
            }
        }
    }

    /** @return list<string> ids */
    private function writeRows(int $n, ?string $tenantId, string $action = 'test.chain'): array
    {
        $ids = [];
        for ($i = 0; $i < $n; $i++) {
            $ids[] = (string) $this->audit($action, null, ['i' => $i], tenantId: $tenantId ?? false)->id;
        }

        return $ids;
    }

    private function seal(): int
    {
        return app(AuditSealer::class)->run();
    }

    private function verify(string $scope = 'full', ?string $tenantId = null): AuditChainVerification
    {
        return app(AuditChainRunner::class)->run(AuditVerifications::queue($scope, $tenantId, 'schedule', null));
    }

    /** @return list<string> */
    private function reasons(AuditChainVerification $run): array
    {
        return array_values(array_unique(array_map(fn ($b) => (string) $b['reason'], (array) $run->breaks)));
    }

    private function row(string $id): object
    {
        return $this->owner()->table('audit_logs')->where('id', $id)->first();
    }

    private function staffGet(User $user, string $uri): TestResponse
    {
        return $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->getJson($uri);
    }

    private function staffPost(User $user, string $uri, array $body): TestResponse
    {
        return $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->postJson($uri, $body);
    }

    // ----- canonical v1 + sealer -----------------------------------------------------------------------------------

    public function test_golden_vectors_match_the_php_canonical_form(): void
    {
        $fixture = json_decode((string) file_get_contents(base_path('tests/Fixtures/audit-chain-v1.json')), true);
        $this->assertGreaterThanOrEqual(8, count($fixture['vectors']));
        $this->assertSame(AuditCanonical::GENESIS, $fixture['genesis']);
        foreach ($fixture['vectors'] as $v) {
            $this->assertSame($v['expected_hash'], AuditCanonical::hash($v['hash_version'], $v['chain_key'], $v['chain_seq'], $v['prev_hash'], $v), $v['name']);
        }
        // tenant_id is not part of the form (P9D-17)
        $v = $fixture['vectors'][1];
        $this->assertSame($v['expected_hash'], AuditCanonical::hash(1, $v['chain_key'], 7, $v['prev_hash'], $v + ['tenant_id' => 'x']));
    }

    public function test_sealer_chains_per_tenant_in_order_and_moves_the_heads(): void
    {
        [$a, $b] = [Tenant::query()->create(['name' => 'Chain A']), Tenant::query()->create(['name' => 'Chain B'])];
        $legacy = strtolower((string) Str::ulid());
        $this->owner()->table('audit_logs')->insert(['id' => $legacy, 'actor_type' => 'system', 'action' => 'test.legacy', 'created_at' => '2020-01-01 00:00:00']);
        $rowsA = $this->writeRows(3, (string) $a->id);
        $rowsB = $this->writeRows(2, (string) $b->id);
        $platform = $this->writeRows(2, null);

        $expected = (int) $this->owner()->table('audit_logs')->whereNull('row_hash')->where('created_at', '>=', AuditChainStatus::cutoverText())->count();
        $this->assertGreaterThanOrEqual(7, $expected); // + rows the fixtures wrote (tenant.created …)
        $this->assertSame($expected, $this->seal());
        $this->assertSame(0, $this->seal(), 'nothing left');

        $base = (int) $this->row($rowsA[0])->chain_seq - 1;
        $prev = $base === 0 ? AuditCanonical::GENESIS : trim((string) $this->owner()->table('audit_logs')->where('chain_key', $a->id)->where('chain_seq', $base)->value('row_hash'));
        foreach ($rowsA as $i => $id) {
            $r = $this->row($id);
            $this->assertSame([(string) $a->id, $base + $i + 1, $prev, 1], [$r->chain_key, (int) $r->chain_seq, trim((string) $r->prev_hash), (int) $r->hash_version]);
            $this->assertSame(AuditCanonical::hash(1, (string) $a->id, $base + $i + 1, $prev, (array) $r), trim((string) $r->row_hash));
            $prev = trim((string) $r->row_hash);
        }
        $this->assertSame(AuditCanonical::PLATFORM_CHAIN, $this->row($platform[1])->chain_key);
        $this->assertSame((int) $this->row($platform[0])->chain_seq + 1, (int) $this->row($platform[1])->chain_seq);
        $this->assertSame((string) $b->id, $this->row($rowsB[1])->chain_key);
        $this->assertNull($this->row($legacy)->row_hash, 'pre-cutover rows stay legacy');

        $heads = SecurityDb::connection()->table('audit_chain_heads')->pluck('seq', 'chain_key')->map(fn ($s) => (int) $s)->all();
        $this->assertSame($base + 3, $heads[(string) $a->id]);
        $this->assertSame((int) $this->row($rowsB[1])->chain_seq, $heads[(string) $b->id]);
        $this->assertSame((int) $this->row($platform[1])->chain_seq, $heads['platform']);
        $this->assertSame($prev, trim((string) SecurityDb::connection()->table('audit_chain_heads')->where('chain_key', $a->id)->value('hash')));

        $this->assertSame('passed', $this->verify()->status);
    }

    public function test_request_id_is_recorded_and_hashed(): void
    {
        Context::add(RequestId::CONTEXT_KEY, 'req-0123456789');
        $id = $this->writeRows(1, null)[0];
        Context::forget(RequestId::CONTEXT_KEY);
        $this->assertSame('req-0123456789', $this->row($id)->request_id);
        $this->seal();
        $r = $this->row($id);
        $without = AuditCanonical::hash(1, 'platform', 1, AuditCanonical::GENESIS, ['request_id' => null] + (array) $r);
        $this->assertNotSame($without, trim((string) $r->row_hash));
        $this->assertSame('passed', $this->verify()->status);
    }

    public function test_disabled_chain_does_nothing(): void
    {
        config(['audit.chain.enabled' => false]);
        $this->writeRows(2, null);
        $this->assertSame(0, $this->seal());
        $this->artisan('audit:seal')->assertSuccessful();
        $this->artisan('audit:verify-chain', ['--scope' => 'full'])->assertSuccessful();
        $this->assertSame(0, SecurityDb::connection()->table('audit_chain_verifications')->count());
        $this->assertSame(2, (int) $this->owner()->table('audit_logs')->whereNull('row_hash')->where('action', 'test.chain')->count());
    }

    // ----- verifier ------------------------------------------------------------------------------------------------

    public function test_verifier_catches_hash_mismatch_on_any_column(): void
    {
        $tenant = Tenant::query()->create(['name' => 'Tamper']);
        $ids = $this->writeRows(4, (string) $tenant->id);
        $this->seal();
        foreach (['action' => 'test.forged', 'meta' => '{"i":99}', 'ip' => '10.0.0.1', 'created_at' => '2030-01-01 00:00:00', 'actor_id' => 'x'] as $column => $value) {
            $original = $this->row($ids[1])->{$column};
            $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[1])->update([$column => $value]));
            $run = $this->verify('tenant', (string) $tenant->id);
            $this->assertSame('failed', $run->status, $column);
            $this->assertSame(['hash_mismatch'], $this->reasons($run), $column);
            $break = $run->breaks[0];
            $this->assertSame([(string) $tenant->id, (int) $this->row($ids[1])->chain_seq, $ids[1]], [$break['chain_key'], $break['seq'], $break['entry_id']]);
            $this->assertNotSame($break['stored_hash'], $break['recomputed_hash']);
            $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[1])->update([$column => $original]));
        }
        $this->assertSame('passed', $this->verify()->status);
    }

    public function test_verifier_catches_prev_gap_head_and_version_breaks(): void
    {
        $tenant = Tenant::query()->create(['name' => 'Tamper 2']);
        $key = (string) $tenant->id;
        $ids = $this->writeRows(5, $key);
        $this->seal();

        // prev_mismatch: a consistent row hash over a forged prev
        $r = $this->row($ids[2]);
        $forgedPrev = str_repeat('f', 64);
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[2])->update([
            'prev_hash' => $forgedPrev, 'row_hash' => AuditCanonical::hash(1, $key, (int) $r->chain_seq, $forgedPrev, (array) $r),
        ]));
        $this->assertContains('prev_mismatch', $this->reasons($this->verify()));
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[2])->update(['prev_hash' => $r->prev_hash, 'row_hash' => $r->row_hash]));
        $this->assertSame('passed', $this->verify()->status);

        // version_unknown
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[0])->update(['hash_version' => 2]));
        $this->assertSame(['version_unknown'], $this->reasons($this->verify()));
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[0])->update(['hash_version' => 1]));

        // head_mismatch
        $head = $this->owner()->table('audit_chain_heads')->where('chain_key', $key)->value('hash');
        $this->owner()->table('audit_chain_heads')->where('chain_key', $key)->update(['hash' => str_repeat('0', 63).'1']);
        $this->assertSame(['head_mismatch'], $this->reasons($this->verify()));
        $this->owner()->table('audit_chain_heads')->where('chain_key', $key)->update(['hash' => $head]);

        // seq_gap: a deleted row in the middle; deleting the newest row is a head_mismatch
        $gapSeq = (int) $this->row($ids[1])->chain_seq;
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[1])->delete());
        $run = $this->verify();
        $this->assertSame(['seq_gap'], $this->reasons($run));
        $this->assertSame([$gapSeq, null], [$run->breaks[0]['seq'], $run->breaks[0]['entry_id']]);
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[4])->delete());
        $this->assertContains('head_mismatch', $this->reasons($this->verify()));
    }

    public function test_recomputed_chain_without_the_anchor_is_caught_by_checkpoints_and_anchors(): void
    {
        $tenant = Tenant::query()->create(['name' => 'Rewrite']);
        $key = (string) $tenant->id;
        $ids = $this->writeRows(3, $key);
        $this->writeRows(2, null);
        $this->seal();
        Log::spy();
        $out = app(AuditAnchors::class)->write();
        $this->assertSame(2, $out['checkpoints']);
        Log::shouldHaveReceived('info')->with(AuditAnchors::LOG_EVENT, \Mockery::on(fn ($ctx) => $ctx['heads_count'] === 2
            && strlen($ctx['anchor_hash']) === 64 && $ctx['anchor_date'] === now()->utc()->format('Y-m-d')))->once();
        $object = json_decode((string) Storage::disk((string) config('storeplix.private_disk'))->get($out['anchor']['object_path']), true);
        $this->assertSame($out['anchor']['anchor_hash'], $object['anchor_hash']);
        $this->assertSame(0, app(AuditAnchors::class)->write()['checkpoints'], 'idempotent: no head moved');
        $this->assertNull(app(AuditAnchors::class)->write()['anchor'], 'one anchor per UTC date');
        $this->assertSame('passed', $this->verify('full')->status);

        // An attacker rewrites the whole tenant chain consistently (rows + head), but not the checkpoints.
        $this->tamper(function ($db) use ($ids, $key): void {
            $prev = trim((string) $db->table('audit_logs')->where('id', $ids[0])->value('prev_hash'));
            foreach ($ids as $id) {
                $db->table('audit_logs')->where('id', $id)->update(['action' => 'test.rewritten']);
                $r = $db->table('audit_logs')->where('id', $id)->first();
                $hash = AuditCanonical::hash(1, $key, (int) $r->chain_seq, $prev, (array) $r);
                $db->table('audit_logs')->where('id', $id)->update(['prev_hash' => $prev, 'row_hash' => $hash]);
                $prev = $hash;
            }
            $db->table('audit_chain_heads')->where('chain_key', $key)->update(['hash' => $prev]);
        });
        $this->assertSame(['checkpoint_mismatch'], $this->reasons($this->verify('full')));

        // ... and also the checkpoint: the anchor no longer matches.
        $this->owner()->table('audit_chain_checkpoints')->where('chain_key', $key)
            ->update(['hash' => trim((string) $this->owner()->table('audit_chain_heads')->where('chain_key', $key)->value('hash'))]);
        $run = $this->verify('full');
        $this->assertSame(['anchor_mismatch'], $this->reasons($run));
        $this->assertSame(AuditAnchors::BREAK_CHAIN_KEY, $run->breaks[0]['chain_key']);
    }

    public function test_incremental_starts_at_the_confirmed_checkpoint(): void
    {
        $this->writeRows(3, null);
        $this->seal();
        $this->travel(1)->seconds();
        app(AuditAnchors::class)->write();
        $this->travel(1)->seconds();
        $full = $this->verify('full');
        $this->assertGreaterThanOrEqual(3, $full->rows_checked);
        $this->writeRows(2, null);
        $this->seal();
        $run = $this->verify('incremental');
        // the 2 new rows + the full run's own `audit_chain.verified` row, nothing before the checkpoint
        $this->assertSame(['passed', 3, 3], [$run->status, $run->rows_checked, $run->rows_total]);
    }

    public function test_tenant_deletion_keeps_the_chain_valid(): void
    {
        $tenant = Tenant::query()->create(['name' => 'Leaving']);
        $ids = $this->writeRows(2, (string) $tenant->id);
        $this->seal();
        $platform = $this->rlsActive() ? DB::connection((string) config('tenancy.admin_connection')) : DB::connection();
        $platform->table('tenants')->where('id', $tenant->id)->delete();
        $this->assertNull($this->row($ids[0])->tenant_id);
        $this->assertSame((string) $tenant->id, $this->row($ids[0])->chain_key);
        $this->assertSame('passed', $this->verify('full')->status);
    }

    public function test_single_flight_reaper_and_command(): void
    {
        $run = AuditVerifications::queue('full', null, 'schedule', null);
        $this->artisan('audit:verify-chain', ['--scope' => 'full'])->assertFailed();
        $this->artisan('audit:verify-chain', ['--scope' => 'nope'])->assertExitCode(2);
        $this->assertSame(0, AuditVerifications::reap());
        $this->travel(16)->minutes();
        $this->artisan('audit:reap-verifications')->assertSuccessful();
        $this->assertSame(['error', 'timed_out'], [$run->refresh()->status, $run->error_code]);
        $this->travelBack();
        $this->writeRows(2, null);
        $this->artisan('audit:seal')->assertSuccessful();
        $this->artisan('audit:seal', ['--limit' => '5001'])->assertExitCode(2);
        $this->artisan('audit:verify-chain', ['--scope' => 'full'])->assertSuccessful();
        $this->artisan('audit:anchor')->assertSuccessful();
    }

    // ----- gauges + alert rules ------------------------------------------------------------------------------------

    public function test_gauges_and_alert_rules(): void
    {
        $metrics = fn () => app(MetricsRenderer::class)->render();
        $this->assertStringNotContainsString("\nstoreplix_audit_chain_last_verify_ok ", $metrics(), 'absent until a run finished');
        $this->assertStringContainsString("\nstoreplix_audit_oldest_unsealed_seconds 0\n", $metrics());
        $rules = fn () => app(AlertRules::class)->compute();
        $this->assertSame('no_data', $rules()['audit_chain_broken']['state']);
        $this->assertSame('ok', $rules()['audit_seal_stale']['state']);

        $id = $this->writeRows(1, null)[0];
        $this->seal();
        $this->verify();
        AuditChainStatus::forgetFacts();
        $this->assertStringContainsString("\nstoreplix_audit_chain_last_verify_ok 1\n", $metrics());
        $this->assertSame('ok', $rules()['audit_chain_broken']['state']);

        // an error run never sets the gauge to 0
        $err = AuditVerifications::queue('full', null, 'schedule', null);
        SecurityDb::connection()->table('audit_chain_verifications')->where('id', $err->id)->update(['status' => 'error', 'error_code' => 'internal', 'finished_at' => now()->addMinute()]);
        $this->assertStringContainsString("\nstoreplix_audit_chain_last_verify_ok 1\n", $metrics());

        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $id)->update(['action' => 'test.forged']));
        $this->verify();
        $this->assertStringContainsString("\nstoreplix_audit_chain_last_verify_ok 0\n", $metrics());
        $broken = $rules()['audit_chain_broken'];
        $this->assertSame('firing', $broken['state']);
        $this->assertArrayHasKey('postgres', $broken['components']);

        // stale sealing: an unsealed row older than 15 min
        $this->writeRows(1, null);
        $this->travel(16)->minutes();
        AuditChainStatus::forgetFacts();
        $this->assertSame(['scheduler'], array_keys($rules()['audit_seal_stale']['components']));
        $this->assertMatchesRegularExpression('/\nstoreplix_audit_oldest_unsealed_seconds 9\d\d\n/', $metrics());
        $this->assertMatchesRegularExpression('/\nstoreplix_audit_unsealed_rows [1-9]\d*\n/', $metrics());
    }

    // ----- endpoints -----------------------------------------------------------------------------------------------

    public function test_chain_endpoints_permission_matrix(): void
    {
        $reads = ['/api/v1/admin/audit-logs/chain', '/api/v1/admin/audit-logs/verifications'];
        foreach (PlatformRole::cases() as $role) {
            $user = $this->staffUser($role);
            foreach ($reads as $uri) {
                $this->staffGet($user, $uri)->assertOk();
            }
            $canStart = in_array($role, [PlatformRole::SuperAdmin, PlatformRole::Support], true);
            $res = $this->staffPost($user, '/api/v1/admin/audit-logs/verifications', ['scope' => 'full']);
            $canStart ? $res->assertStatus(202) : $res->assertForbidden();
            $export = $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($user))->get('/api/v1/admin/audit-logs/export');
            $role === PlatformRole::SuperAdmin ? $export->assertOk() : $export->assertForbidden();
        }
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $this->asAdminSurface(SessionSurface::MERCHANT)->flushHeaders()->withHeaders($this->adminHeaders($sa))->getJson($reads[0])->assertForbidden();
        $this->asAdminSurface(SessionSurface::IMPERSONATION)->flushHeaders()->withHeaders($this->adminHeaders($sa))
            ->postJson('/api/v1/admin/audit-logs/verifications', ['scope' => 'full'])->assertForbidden();
        [$merchant, $tenant] = $this->merchant();
        $this->flushHeaders()->withHeaders($this->tenantHeaders($merchant, $tenant))->getJson($reads[0])->assertForbidden();
        $this->flushSession();
        $this->app['auth']->forgetGuards();
        $this->flushHeaders()->withHeaders(['Referer' => self::ADMIN_ORIGIN.'/'])->getJson($reads[0])->assertUnauthorized();
    }

    public function test_summary_states_start_verification_and_detail(): void
    {
        $sa = $this->staffUser(PlatformRole::SuperAdmin, ['name' => 'Asha Admin']);
        $summary = $this->staffGet($sa, '/api/v1/admin/audit-logs/chain')->assertOk()->json('data');
        $this->assertSame(['status', 'last_verified_at', 'entries_checked', 'entries_total', 'progress_percent', 'broken_at', 'failure_reason',
            'current', 'last_finished', 'next_scheduled_at', 'chains', 'unsealed_rows', 'oldest_unsealed_seconds', 'legacy_rows_estimate',
            'cutover_at', 'last_anchor_at'], array_keys($summary));
        $this->assertSame('never_verified', $summary['status']);
        $this->assertStringEndsWith('T21:00:00Z', (string) $summary['next_scheduled_at'], '03:00 Asia/Dhaka');

        // verifying: progress while a run is active
        $active = AuditVerifications::queue('full', null, 'schedule', null);
        SecurityDb::connection()->table('audit_chain_verifications')->where('id', $active->id)->update(['status' => 'running', 'rows_total' => 200, 'rows_checked' => 50, 'started_at' => now(), 'progress_at' => now()]);
        $s = $this->staffGet($sa, '/api/v1/admin/audit-logs/chain')->json('data');
        $this->assertSame(['verifying', 50, 200, 25], [$s['status'], $s['entries_checked'], $s['entries_total'], $s['progress_percent']]);
        $this->staffPost($sa, '/api/v1/admin/audit-logs/verifications', ['scope' => 'full'])->assertStatus(409)->assertJsonPath('error.code', 'verification_running');
        SecurityDb::connection()->table('audit_chain_verifications')->where('id', $active->id)->update(['status' => 'error', 'error_code' => 'timed_out', 'finished_at' => now()]);
        $s = $this->staffGet($sa, '/api/v1/admin/audit-logs/chain')->json('data');
        $this->assertSame(['failed', 'timed_out'], [$s['status'], $s['failure_reason']]);

        // intact after a staff-started run (sync queue in tests), audited
        $ids = $this->writeRows(3, null);
        $this->seal();
        $this->travel(1)->seconds();
        $res = $this->staffPost($sa, '/api/v1/admin/audit-logs/verifications', ['scope' => 'full'])->assertStatus(202)->json('data');
        $this->assertSame(['staff', $sa->id, 'Asha Admin'], [$res['triggered_by']['type'], $res['triggered_by']['id'], $res['triggered_by']['name']]);
        $this->assertTrue($this->platformTable('audit_logs')->where('action', 'audit_chain.verification_started')->where('actor_id', $sa->id)->exists());
        $this->assertTrue($this->platformTable('audit_logs')->where('action', 'audit_chain.verified')->exists());
        $this->assertSame('intact', $this->staffGet($sa, '/api/v1/admin/audit-logs/chain')->json('data.status'));

        // broken: broken_at + the row is `broken` in the list and in filter[chain_status]=broken
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('id', $ids[1])->update(['ip' => '198.51.100.9']));
        $this->travel(1)->seconds();
        $run = $this->staffPost($sa, '/api/v1/admin/audit-logs/verifications', ['scope' => 'full'])->json('data');
        $this->assertSame('failed', $run['status']);
        $s = $this->staffGet($sa, '/api/v1/admin/audit-logs/chain')->json('data');
        $this->assertSame('broken', $s['status']);
        $this->assertSame([$ids[1], 2, 'platform'], [$s['broken_at']['entry_id'], $s['broken_at']['sequence'], $s['broken_at']['chain_key']]);
        $this->assertSame($ids[1], $s['last_finished']['breaks'][0]['entry_id']);
        $broken = $this->staffGet($sa, '/api/v1/admin/audit-logs?filter[chain_status]=broken')->assertOk()->json('data');
        $this->assertSame([$ids[1]], array_column($broken, 'id'));
        $this->assertSame('broken', $broken[0]['chain']['status']);
        $this->assertTrue($this->platformTable('audit_logs')->where('action', 'audit_chain.verification_failed')->exists());

        $detail = $this->staffGet($this->staffUser(PlatformRole::ReadOnly), '/api/v1/admin/audit-logs/verifications/'.$run['id'])->assertOk()->json('data');
        $this->assertSame(['chain_key', 'tenant', 'seq', 'entry_id', 'action', 'occurred_at', 'reason', 'stored_hash', 'recomputed_hash', 'prev_hash'], array_keys($detail['breaks'][0]));
        $this->staffGet($sa, '/api/v1/admin/audit-logs/verifications/'.strtolower((string) Str::ulid()))->assertNotFound();
        $this->staffGet($sa, '/api/v1/admin/audit-logs/verifications/nope')->assertNotFound();
        $list = $this->staffGet($sa, '/api/v1/admin/audit-logs/verifications')->json('data');
        $this->assertSame($run['id'], $list[0]['id'], 'newest first');

        // validation
        $this->staffPost($sa, '/api/v1/admin/audit-logs/verifications', ['scope' => 'tenant'])->assertStatus(422);
        $this->staffPost($sa, '/api/v1/admin/audit-logs/verifications', ['scope' => 'tenant', 'tenant_id' => strtolower((string) Str::ulid())])->assertStatus(422);
        $this->staffPost($sa, '/api/v1/admin/audit-logs/verifications', ['scope' => 'everything'])->assertStatus(422);
    }

    public function test_audit_entry_gains_request_id_chain_and_changes_with_chain_filters(): void
    {
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $legacy = strtolower((string) Str::ulid());
        $this->owner()->table('audit_logs')->insert(['id' => $legacy, 'actor_type' => 'system', 'action' => 'test.legacy', 'created_at' => '2020-01-01 00:00:00',
            'meta' => json_encode(['from' => 'staff', 'to' => 'admin'])]);
        Context::add(RequestId::CONTEXT_KEY, 'req-abcdefgh');
        $sealed = (string) $this->audit('test.diff', null, ['diff' => ['role' => ['before' => 'staff', 'after' => 'admin'], 'credentials' => ['redacted' => true]]], tenantId: false)->id;
        Context::forget(RequestId::CONTEXT_KEY);
        $this->seal();
        $pending = (string) $this->audit('test.pending', null, ['changed' => ['name', 'phone']], tenantId: false)->id;

        $rows = collect($this->staffGet($sa, '/api/v1/admin/audit-logs?per_page=100')->assertOk()->json('data'))->keyBy('id');
        $this->assertSame('req-abcdefgh', $rows[$sealed]['request_id']);
        $this->assertSame(['sealed', 'platform', 1], [$rows[$sealed]['chain']['status'], $rows[$sealed]['chain']['chain_key'], $rows[$sealed]['chain']['seq']]);
        $this->assertSame(AuditCanonical::GENESIS, $rows[$sealed]['chain']['prev_hash']);
        $this->assertMatchesRegularExpression('/^[0-9a-f]{64}$/', $rows[$sealed]['chain']['hash']);
        $this->assertSame([
            ['field' => 'role', 'kind' => 'values', 'before' => 'staff', 'after' => 'admin'],
            ['field' => 'credentials', 'kind' => 'redacted', 'before' => null, 'after' => null],
        ], $rows[$sealed]['changes']);
        $this->assertSame(['status' => 'pending', 'chain_key' => null, 'seq' => null, 'hash' => null, 'prev_hash' => null], $rows[$pending]['chain']);
        $this->assertSame([['field' => 'name', 'kind' => 'changed', 'before' => null, 'after' => null], ['field' => 'phone', 'kind' => 'changed', 'before' => null, 'after' => null]], $rows[$pending]['changes']);
        $this->assertSame('legacy', $rows[$legacy]['chain']['status']);
        $this->assertSame([['field' => 'value', 'kind' => 'values', 'before' => 'staff', 'after' => 'admin']], $rows[$legacy]['changes']);

        foreach (['sealed' => $sealed, 'pending' => $pending, 'legacy' => $legacy] as $status => $id) {
            $ids = array_column($this->staffGet($sa, "/api/v1/admin/audit-logs?per_page=100&filter[chain_status]={$status}")->assertOk()->json('data'), 'id');
            $this->assertContains($id, $ids, $status);
            foreach ($ids as $other) {
                $this->assertSame($status, $rows[$other]['chain']['status'] ?? $status, "{$status} filter returned {$other}");
            }
        }
        $this->staffGet($sa, '/api/v1/admin/audit-logs?filter[chain_status]=bogus')->assertStatus(422);
        $this->assertSame([], $this->staffGet($sa, '/api/v1/admin/audit-logs?filter[chain_status]=broken')->json('data'));
    }

    public function test_csv_export_neutralises_caps_audits_and_throttles(): void
    {
        $sa = $this->staffUser(PlatformRole::SuperAdmin);
        $this->audit('test.export', null, ['note' => '=HYPERLINK("http://evil")'], tenantId: false);
        $this->audit('test.export', null, ['note' => 'plain'], tenantId: false);
        $this->seal();
        $get = fn (string $q = '') => $this->asAdminSurface()->flushHeaders()->withHeaders($this->adminHeaders($sa))->get('/api/v1/admin/audit-logs/export'.$q);

        $res = $get('?filter[action]=test.export')->assertOk();
        $this->assertStringStartsWith('text/csv', (string) $res->headers->get('Content-Type'));
        $this->assertStringContainsString('attachment; filename="audit-log-', (string) $res->headers->get('Content-Disposition'));
        $lines = array_values(array_filter(explode("\n", $res->streamedContent())));
        $this->assertSame(implode(',', AdminAuditExportController::COLUMNS), $lines[0]);
        $this->assertCount(3, $lines);
        $csv = array_map(fn ($l) => str_getcsv($l, escape: ''), $lines);
        $this->assertSame('sealed', $csv[1][16]);
        $this->assertMatchesRegularExpression('/^[0-9a-f]{64}$/', $csv[1][19]);
        $this->assertStringNotContainsString(',=HYPERLINK', $res->streamedContent());
        $log = $this->platformTable('audit_logs')->where('action', 'audit_logs.exported')->first();
        $this->assertSame(['filters' => ['action' => 'test.export'], 'row_count' => 2], array_diff_key(json_decode((string) $log->meta, true), ['platform_role' => 1]));
        $this->assertSame($sa->id, $log->actor_id);

        // a formula at the start of a cell is neutralised
        Context::add(RequestId::CONTEXT_KEY, 'req-12345678');
        $this->audit('test.formula', null, [], tenantId: false);
        $this->tamper(fn ($db) => $db->table('audit_logs')->where('action', 'test.formula')->update(['user_agent' => '=cmd|/c calc']));
        $content = $get('?filter[action]=test.formula')->assertOk()->streamedContent();
        $this->assertStringContainsString("'=cmd|/c calc", $content);

        config(['audit.export.max_rows' => 2]);
        $get()->assertStatus(422)->assertJsonPath('error.code', 'export_too_large')->assertJsonPath('error.details.limit', 2);
        $get()->assertStatus(422);
        $get()->assertStatus(422); // 5th request of the hour
        $get()->assertStatus(429); // 5 per hour per staff
    }
}
