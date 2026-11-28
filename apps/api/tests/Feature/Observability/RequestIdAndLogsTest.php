<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Tenancy\Middleware\ResetDatabaseTenant;
use App\Support\Observability\Middleware\AssignRequestId;
use App\Support\Observability\Middleware\LogRequest;
use App\Support\Observability\Middleware\RecordHttpMetrics;
use App\Support\Observability\RequestId;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Queue\InteractsWithQueue;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Facades\Context;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\Route;
use PHPUnit\Framework\Attributes\Group;
use RuntimeException;
use Tests\Support\ObservabilityFixtures;
use Tests\Support\PlatformStaffFixtures;
use Tests\TestCase;

/**
 * PHASE-9A P9A-3 – P9A-7, §14.1, S351: X-Request-Id kept / replaced / returned on 200, 4xx, 5xx and 204 and carried into
 * a queued job's log context; every log line is one JSON object with the context fields; the access log line.
 */
#[Group('observability')]
#[Group('security')]
class RequestIdAndLogsTest extends TestCase
{
    use ObservabilityFixtures, PlatformStaffFixtures, RefreshDatabase;

    protected function setUp(): void
    {
        parent::setUp();
        Route::middleware('api')->group(function (): void {
            Route::get('api/v1/test-obs/boom', fn () => throw new RuntimeException('boom with Bearer abcdefghijklmnop'))->name('test.obs.boom');
            Route::get('api/v1/test-obs/empty', fn () => response()->noContent())->name('test.obs.empty');
        });
    }

    public function test_middleware_order_keeps_the_rls_reset_first(): void
    {
        $global = $this->app->make(Kernel::class)->getGlobalMiddleware();
        $this->assertSame([ResetDatabaseTenant::class, AssignRequestId::class, RecordHttpMetrics::class, LogRequest::class], array_slice($global, 0, 4));
    }

    public function test_a_well_formed_inbound_id_is_kept_on_every_kind_of_response(): void
    {
        $id = 'req-ABC.123_xyz';
        $this->withHeaders([RequestId::HEADER => $id])->getJson('/api/v1/health')->assertOk()->assertHeader(RequestId::HEADER, $id);
        $this->withHeaders([RequestId::HEADER => $id])->getJson('/api/v1/no-such-route')->assertNotFound()->assertHeader(RequestId::HEADER, $id);
        $this->withHeaders([RequestId::HEADER => $id])->postJson('/api/v1/auth/login', [])->assertStatus(422)->assertHeader(RequestId::HEADER, $id);
        $this->withHeaders([RequestId::HEADER => $id])->getJson('/api/v1/test-obs/boom')->assertStatus(500)->assertHeader(RequestId::HEADER, $id);
        $this->withHeaders([RequestId::HEADER => $id])->getJson('/api/v1/test-obs/empty')->assertNoContent()->assertHeader(RequestId::HEADER, $id);
        $this->withHeaders([RequestId::HEADER => $id])->getJson('/api/v1/health/ready')->assertHeader(RequestId::HEADER, $id);
    }

    /** S351: newlines, quotes, too long / too short or odd characters are replaced by a fresh ULID. */
    public function test_malformed_inbound_ids_are_replaced(): void
    {
        foreach (["abc\ndef-1234", 'abc"def-1234', str_repeat('a', 65), 'short', 'has space 1234', '<script>12345', "id\r\nX-Injected: 1"] as $bad) {
            $response = $this->call('GET', '/api/v1/health', [], [], [], ['HTTP_X_REQUEST_ID' => $bad, 'HTTP_ACCEPT' => 'application/json']);
            $got = (string) $response->headers->get(RequestId::HEADER);
            $this->assertNotSame($bad, $got);
            $this->assertMatchesRegularExpression('/^[0-9A-HJKMNP-TV-Z]{26}$/', $got, json_encode($bad));
        }
        $first = (string) $this->getJson('/api/v1/health')->headers->get(RequestId::HEADER);
        $second = (string) $this->getJson('/api/v1/health')->headers->get(RequestId::HEADER);
        $this->assertNotSame($first, $second);
    }

    public function test_access_log_line_is_json_with_the_context_fields_and_nothing_secret(): void
    {
        $file = $this->captureJsonLog();
        $staff = $this->staffUser(PlatformRole::Support);
        $this->asAdminSurface()->withHeaders($this->adminHeaders($staff) + [RequestId::HEADER => 'admin-req-0001'])
            ->getJson('/api/v1/admin/health/summary?token=supersecret')->assertOk();

        $lines = $this->linesWithMessage($file, 'http.request');
        $line = collect($lines)->firstWhere('request_id', 'admin-req-0001');
        $this->assertNotNull($line, json_encode($lines));
        foreach (['time', 'level', 'message', 'context', 'request_id', 'platform_user_id', 'route'] as $field) {
            $this->assertArrayHasKey($field, $line);
        }
        $this->assertSame($staff->id, $line['platform_user_id']);
        $this->assertArrayNotHasKey('user_id', $line);
        $this->assertSame('admin.health.summary', $line['context']['route']);
        $this->assertSame(200, $line['context']['status']);
        $this->assertSame('GET', $line['context']['method']);
        $this->assertIsInt($line['context']['duration_ms']);
        $this->assertStringNotContainsString('supersecret', (string) file_get_contents($file));
        $this->assertStringNotContainsString('?token', (string) file_get_contents($file));
    }

    public function test_merchant_requests_carry_tenant_and_user_ids(): void
    {
        $file = $this->captureJsonLog();
        [$user, $tenant] = $this->merchant();
        $store = $this->storeFor($tenant, 'obslog');
        $this->withHeaders($this->tenantHeaders($user, $tenant) + [RequestId::HEADER => 'merchant-req-01'])
            ->getJson('/api/v1/stores/'.$store->id)->assertOk();
        $line = collect($this->linesWithMessage($file, 'http.request'))->firstWhere('request_id', 'merchant-req-01');
        $this->assertNotNull($line);
        $this->assertSame($tenant->id, $line['tenant_id']);
        $this->assertSame($user->id, $line['user_id']);
        $this->assertSame($store->id, $line['store_id']);
        $this->assertSame('stores.show', $line['route']);
    }

    public function test_unmatched_routes_and_unhandled_errors_are_logged_without_secrets(): void
    {
        $file = $this->captureJsonLog();
        $this->withHeaders([RequestId::HEADER => 'boom-request-1'])->getJson('/api/v1/test-obs/boom')->assertStatus(500);
        $this->getJson('/api/v1/nothing-here')->assertNotFound();
        $raw = (string) file_get_contents($file);
        $this->assertStringNotContainsString('abcdefghijklmnop', $raw);
        $error = collect($this->logLines($file))->first(fn (array $l) => $l['level'] === 'error' && ($l['request_id'] ?? null) === 'boom-request-1');
        $this->assertNotNull($error, $raw);
        $this->assertStringContainsString('Bearer [redacted]', json_encode($error) ?: '');
        $this->assertContains('unmatched', array_map(fn ($l) => $l['context']['route'] ?? null, $this->linesWithMessage($file, 'http.request')));
    }

    /** P9A-4 / P9A-7: the request id follows a queued job (Context is dehydrated into the payload); job.* lines. */
    public function test_request_id_is_propagated_into_a_queued_jobs_log_context(): void
    {
        config(['queue.default' => 'database']);
        $file = $this->captureJsonLog();
        Context::add('request_id', 'job-origin-0001');
        Queue::connection('database')->push(new ObservabilityProbeJob);
        Context::forget('request_id');

        Artisan::call('queue:work', ['connection' => 'database', '--once' => true, '--queue' => 'default', '--stop-when-empty' => true]);

        $inside = collect($this->linesWithMessage($file, 'probe job ran'))->first();
        $this->assertNotNull($inside, (string) file_get_contents($file));
        $this->assertSame('job-origin-0001', $inside['request_id']);
        $this->assertSame(ObservabilityProbeJob::class, $inside['job']);
        $this->assertSame('default', $inside['queue']);
        $this->assertSame(1, $inside['attempt']);
        $processed = collect($this->linesWithMessage($file, 'job.processed'))->first();
        $this->assertNotNull($processed);
        $this->assertSame(ObservabilityProbeJob::class, $processed['context']['job']);
        $this->assertIsInt($processed['context']['duration_ms']);
    }

    public function test_every_line_is_a_single_json_object(): void
    {
        $file = $this->captureJsonLog();
        Log::info("multi\nline message with 01712345678", ['nested' => ['phone' => '01812345678', 'password' => 'p@ss']]);
        $lines = $this->logLines($file);
        $this->assertCount(1, $lines);
        $this->assertSame("multi\nline message with 017******78", $lines[0]['message']);
        $this->assertSame('018******78', $lines[0]['context']['nested']['phone']);
        $this->assertSame('[redacted]', $lines[0]['context']['nested']['password']);
        $this->assertSame('info', $lines[0]['level']);
    }
}

/** Test job: logs one line from inside the worker. */
class ObservabilityProbeJob implements ShouldQueue
{
    use Dispatchable;
    use InteractsWithQueue;
    use Queueable;

    public function handle(): void
    {
        Log::info('probe job ran');
    }
}
