<?php

declare(strict_types=1);

namespace Tests\Feature\Backups;

use App\Domain\Backups\BackupReports;
use App\Domain\Backups\BackupText;
use App\Domain\Backups\Models\BackupRun;
use App\Domain\Backups\Models\BackupStatusReport;
use App\Domain\Backups\Models\RestoreDrill;
use App\Domain\Observability\Alerts\AlertRules;
use Carbon\Carbon;
use Carbon\CarbonImmutable;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Group;
use Tests\Support\BackupFixtures;
use Tests\Support\ForksRaces;
use Tests\Support\ObservabilityFixtures;
use Tests\TestCase;

/**
 * PHASE-9B §4, P9B-7, P9B-8, S364, S366, S367: the three machine report endpoints — 404 with an empty token, 401
 * missing / wrong bearer (before validation), 422 per field, 201 then 200 replay unchanged, concurrent replay (Postgres
 * race) → one row, older status snapshots ignored, free text redacted + truncated, DRILL-n numbering, within_rto and
 * result enforced by the API, limiter, log line without the body.
 */
#[Group('backups')]
#[Group('security')]
class BackupReportsTest extends TestCase
{
    use BackupFixtures, ForksRaces, ObservabilityFixtures, RefreshDatabase;

    private const TOKEN = 'backup-report-token-0123456789abcdef012345';

    protected function setUp(): void
    {
        parent::setUp();
        config(['backups.report_token' => self::TOKEN]);
        // A fixed clock (A7): bodies are built from now() more than once per test, and a second boundary between two
        // calls made "the same time again" a newer snapshot.
        CarbonImmutable::setTestNow(CarbonImmutable::now()->startOfSecond());
        Carbon::setTestNow(CarbonImmutable::now());
    }

    protected function tearDown(): void
    {
        CarbonImmutable::setTestNow();
        Carbon::setTestNow();
        parent::tearDown();
    }

    /** @param array<string, mixed> $body */
    private function report(string $path, array $body, ?string $token = self::TOKEN): TestResponse
    {
        $headers = ['Referer' => 'http://db-1.internal/', 'Accept' => 'application/json'];
        if ($token !== null) {
            $headers['Authorization'] = 'Bearer '.$token;
        }

        return $this->withHeaders($headers)->postJson('/api/v1/internal/backups/'.$path, $body);
    }

    /** @return array<string, mixed> */
    private function runBody(array $overrides = []): array
    {
        $now = CarbonImmutable::now();

        return array_merge([
            'run_id' => 'db-1:20261129-200001F',
            'kind' => 'full',
            'status' => 'succeeded',
            'started_at' => $now->subMinutes(15)->toIso8601ZuluString(),
            'finished_at' => $now->subMinute()->toIso8601ZuluString(),
            'label' => '20261129-200001F',
            'size_bytes' => 1_503_238_553,
            'reporter' => 'db-1',
            'tool_version' => '2.54.0',
        ], $overrides);
    }

    /** @return array<string, mixed> */
    private function drillBody(array $overrides = []): array
    {
        $now = CarbonImmutable::now();
        $checks = [];
        foreach (array_keys(RestoreDrill::CHECKS) as $key) {
            if ($key !== 'within_rto') {
                $checks[] = ['key' => $key, 'passed' => true, 'detail' => null];
            }
        }

        return array_merge([
            'run_id' => 'drill-vm-1:20261129T040000',
            'started_at' => $now->subMinutes(50)->toIso8601ZuluString(),
            'finished_at' => $now->subMinutes(10)->toIso8601ZuluString(),
            'target_time' => $now->subMinutes(80)->toIso8601ZuluString(),
            'result' => 'passed',
            'run_by' => 'Rahim Uddin',
            'host' => 'drill-vm-1',
            'restored_from_label' => '20261129-200001F',
            'recovered_to' => $now->subMinutes(80)->toIso8601ZuluString(),
            'durations' => ['restore_seconds' => 1420, 'wal_replay_seconds' => 312, 'verify_seconds' => 95, 'total_seconds' => 2400],
            'checks' => $checks,
            'notes' => 'All good.',
            'release' => 'abc1234',
        ], $overrides);
    }

    /** @return array<string, mixed> */
    private function statusBody(array $overrides = []): array
    {
        $now = CarbonImmutable::now();

        return array_merge([
            'reported_at' => $now->toIso8601ZuluString(),
            'reporter' => 'db-1',
            'earliest_recovery_at' => $now->subDays(14)->toIso8601ZuluString(),
            'latest_recovery_at' => $now->subSeconds(40)->toIso8601ZuluString(),
            'repository' => ['size_bytes' => 9_234_567_890, 'full_count' => 3, 'differential_count' => 15, 'wal_size_bytes' => 2_147_483_648, 'encrypted' => true],
            'archiver' => ['last_archived_at' => $now->subSeconds(40)->toIso8601ZuluString(), 'last_archived_wal' => '00000001000000A3000000C1',
                'failed_count' => 3, 'last_failed_at' => null, 'last_failed_wal' => null, 'archive_mode' => 'on'],
        ], $overrides);
    }

    public function test_empty_token_disables_every_endpoint(): void
    {
        config(['backups.report_token' => '']);
        foreach (['runs' => $this->runBody(), 'drills' => $this->drillBody(), 'status' => $this->statusBody()] as $path => $body) {
            $this->report($path, $body)->assertNotFound()->assertJsonPath('error.code', 'not_found');
            $this->report($path, [], null)->assertNotFound();
        }
        $this->assertSame(0, BackupRun::query()->count());
    }

    public function test_missing_or_wrong_bearer_is_401_before_validation(): void
    {
        foreach (['runs', 'drills', 'status'] as $path) {
            $this->report($path, [], null)->assertStatus(401)->assertJsonPath('error.code', 'unauthenticated');
            $this->report($path, [], 'wrong-token')->assertStatus(401);
            $this->report($path, [], self::TOKEN.'x')->assertStatus(401);
        }
        // never from the query string
        $this->withHeaders(['Referer' => 'http://db-1.internal/'])->postJson('/api/v1/internal/backups/runs?token='.self::TOKEN, $this->runBody())->assertStatus(401);
        $this->assertSame(0, BackupRun::query()->count());
    }

    public function test_only_post_routes_and_no_get(): void
    {
        $this->withHeaders(['Authorization' => 'Bearer '.self::TOKEN])->getJson('/api/v1/internal/backups/runs')->assertStatus(405);
    }

    public function test_run_201_then_replay_200_unchanged(): void
    {
        $first = $this->report('runs', $this->runBody())->assertCreated()
            ->assertJsonPath('data.kind', 'full')
            ->assertJsonPath('data.label', '20261129-200001F')
            ->assertJsonPath('data.description', null)
            ->assertJsonPath('data.duration_seconds', 840)
            ->assertJsonPath('data.size_bytes', 1_503_238_553)
            ->assertJsonPath('data.status', 'succeeded')
            ->assertJsonPath('data.error', null);
        $this->assertSame(['id', 'kind', 'label', 'description', 'started_at', 'finished_at', 'duration_seconds', 'size_bytes', 'status', 'error'], array_keys($first->json('data')));
        $this->assertMatchesRegularExpression('/^[0-9a-z]{26}$/', (string) $first->json('data.id'));

        $replay = $this->report('runs', $this->runBody(['status' => 'failed', 'size_bytes' => 1, 'error' => 'changed']))->assertOk();
        $this->assertSame($first->json('data'), $replay->json('data'));
        $this->assertSame(1, BackupRun::query()->count());
        $this->assertSame('succeeded', BackupRun::query()->sole()->status);
    }

    public function test_label_less_runs_get_a_fixed_description(): void
    {
        $this->report('runs', $this->runBody(['run_id' => 'db-1:expire-20261129T200500', 'kind' => 'expire', 'label' => null, 'size_bytes' => -1_288_490_188]))
            ->assertCreated()->assertJsonPath('data.description', 'Expired backups older than 14 days')->assertJsonPath('data.size_bytes', -1_288_490_188);
        $this->report('runs', $this->runBody(['run_id' => 'db-1:check-20261129T211700', 'kind' => 'archive_check', 'label' => null, 'size_bytes' => null]))
            ->assertCreated()->assertJsonPath('data.description', 'WAL archive round trip');
    }

    public function test_run_validation_per_field(): void
    {
        $now = CarbonImmutable::now();
        $cases = [
            'run_id' => [['run_id' => 'short'], ['run_id' => 'has space in it'], ['run_id' => str_repeat('a', 81)], ['run_id' => null]],
            'kind' => [['kind' => 'incremental'], ['kind' => null]],
            'status' => [['status' => 'running']],
            'started_at' => [['started_at' => 'yesterday-ish'], ['started_at' => $now->toIso8601ZuluString(), 'finished_at' => $now->subMinute()->toIso8601ZuluString()]],
            'finished_at' => [['finished_at' => $now->addMinutes(10)->toIso8601ZuluString()], ['started_at' => $now->subDays(32)->toIso8601ZuluString(), 'finished_at' => $now->subDays(31)->toIso8601ZuluString()]],
            'label' => [['label' => 'bad label!'], ['label' => str_repeat('a', 65)]],
            'size_bytes' => [['size_bytes' => -5], ['size_bytes' => 'big'], ['size_bytes' => 1.5]],
            'error' => [['error' => str_repeat('e', 2001)]],
            'reporter' => [['reporter' => 'db 1'], ['reporter' => str_repeat('r', 65)]],
            'tool_version' => [['tool_version' => str_repeat('v', 33)]],
        ];
        foreach ($cases as $field => $variants) {
            foreach ($variants as $i => $override) {
                $this->report('runs', $this->runBody($override + ['run_id' => 'db-1:case-'.$field.'-'.$i]))
                    ->assertStatus(422)->assertJsonPath('error.code', 'validation_failed')->assertJsonValidationErrors([$field], 'error.details');
            }
        }
        // negative size is allowed for expire only; unknown keys are ignored
        $this->report('runs', $this->runBody(['run_id' => 'db-1:expire-ok-1', 'kind' => 'expire', 'label' => null, 'size_bytes' => -5, 'surprise' => 'ignored']))->assertCreated();
        $this->assertSame(1, BackupRun::query()->count());
    }

    public function test_error_is_redacted_and_truncated(): void
    {
        $error = 'ERROR: [039]: HTTP 403 key AKIAIOSFODNN7EXAMPLE secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY, '
            .'Authorization: Bearer abc.def.ghi, url postgres://storeplix:hunter2pass@db-1:5432/storeplix, PGPASSWORD=hunter2pass '
            .str_repeat('x', 400);
        $row = $this->report('runs', $this->runBody(['status' => 'failed', 'error' => $error]))->assertCreated()->json('data');
        $stored = (string) $row['error'];
        $this->assertLessThanOrEqual(200, mb_strlen($stored));
        foreach (['AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'abc.def.ghi', 'hunter2pass'] as $secret) {
            $this->assertStringNotContainsString($secret, $stored);
            $this->assertStringNotContainsString($secret, (string) BackupRun::query()->sole()->error);
        }
        $this->assertStringContainsString('[redacted]', $stored);
    }

    public function test_drill_201_replay_200_number_labels_and_rto(): void
    {
        $first = $this->report('drills', $this->drillBody())->assertCreated()
            ->assertJsonPath('data.result', 'passed')
            ->assertJsonPath('data.target_seconds', 3600)
            ->assertJsonPath('data.durations.total_seconds', 2400)
            ->assertJsonPath('data.checks_total', 12)
            ->assertJsonPath('data.checks_passed', 12)
            ->assertJsonPath('data.report_source', 'infrastructure/backup/restore-drill.sh');
        $checks = $first->json('data.checks');
        $this->assertSame('migrations_current', $checks[0]['key']);
        $this->assertSame('Migrations current', $checks[0]['label']);
        $this->assertSame(['key' => 'within_rto', 'label' => 'Finished under 1 h', 'passed' => true, 'detail' => '40 min (target 60 min)'], end($checks));
        $this->assertSame(['id', 'number', 'reference', 'started_at', 'finished_at', 'target_time', 'run_by', 'host', 'durations', 'target_seconds', 'result',
            'checks_passed', 'checks_total', 'restored_from_label', 'recovered_to', 'checks', 'notes', 'release', 'report_source', 'received_at'], array_keys($first->json('data')));

        $this->assertSame($first->json('data'), $this->report('drills', $this->drillBody(['result' => 'failed']))->assertOk()->json('data'));
        // DRILL-n: consecutive numbers (the Postgres sequence is not reset between tests, so relative)
        $n = (int) $first->json('data.number');
        $this->assertSame(sprintf('DRILL-%04d', $n), $first->json('data.reference'));
        $this->report('drills', $this->drillBody(['run_id' => 'drill-vm-1:20261130T040000']))->assertCreated()
            ->assertJsonPath('data.number', $n + 1)->assertJsonPath('data.reference', sprintf('DRILL-%04d', $n + 1));
        $this->assertSame(2, RestoreDrill::query()->count());
    }

    public function test_api_overrides_within_rto_and_forces_failed(): void
    {
        // a reporter that claims within_rto and passed while the total is over the RTO and a check failed
        $checks = $this->drillBody()['checks'];
        $checks[3]['passed'] = false;
        $checks[3]['detail'] = 'orders 12% below source at target time';
        $checks[] = ['key' => 'within_rto', 'passed' => true];
        $row = $this->report('drills', $this->drillBody(['checks' => $checks, 'durations' => ['total_seconds' => 4000, 'restore_seconds' => 3000]]))
            ->assertCreated()->json('data');
        $this->assertSame('failed', $row['result']);
        $within = collect($row['checks'])->firstWhere('key', 'within_rto');
        $this->assertFalse($within['passed']);
        $this->assertSame(10, $row['checks_passed']);
        $this->assertSame(12, $row['checks_total']);
        $this->assertNull($row['durations']['wal_replay_seconds']);
        $this->assertFalse(RestoreDrill::query()->sole()->within_rto);
    }

    public function test_drill_validation_per_field(): void
    {
        $now = CarbonImmutable::now();
        $dup = $this->drillBody()['checks'];
        $dup[] = $dup[0];
        $cases = [
            'run_id' => [['run_id' => 'x']],
            'target_time' => [['target_time' => $now->subMinutes(40)->toIso8601ZuluString()]], // after started_at
            'started_at' => [['started_at' => $now->subMinutes(5)->toIso8601ZuluString()]], // after finished_at
            'result' => [['result' => 'ok']],
            'host' => [['host' => 'drill vm']],
            'run_by' => [['run_by' => str_repeat('n', 81)]],
            'durations' => [['durations' => null]],
            'durations.total_seconds' => [['durations' => ['restore_seconds' => 1000, 'total_seconds' => 999]], ['durations' => ['total_seconds' => 86401]], ['durations' => ['total_seconds' => -1]]],
            'durations.restore_seconds' => [['durations' => ['restore_seconds' => -1, 'total_seconds' => 10]]],
            'checks' => [['checks' => array_fill(0, 13, ['key' => 'api_boots', 'passed' => true])]],
            'checks.11.key' => [['checks' => $dup]],
            'checks.0.key' => [['checks' => [['key' => 'made_up', 'passed' => true]]]],
            'checks.0.passed' => [['checks' => [['key' => 'api_boots']]]],
            'checks.0.detail' => [['checks' => [['key' => 'api_boots', 'passed' => true, 'detail' => str_repeat('d', 201)]]]],
            'notes' => [['notes' => str_repeat('n', 2001)]],
            'release' => [['release' => str_repeat('r', 65)]],
        ];
        foreach ($cases as $field => $variants) {
            foreach ($variants as $i => $override) {
                $this->report('drills', $override + $this->drillBody(['run_id' => 'drill:case-'.$i.'-'.md5($field)]))
                    ->assertStatus(422)->assertJsonValidationErrors([$field], 'error.details');
            }
        }
        $this->assertSame(0, RestoreDrill::query()->count());
    }

    public function test_drill_notes_and_details_are_redacted(): void
    {
        $checks = $this->drillBody()['checks'];
        $checks[0]['detail'] = 'token=supersecretvalue123 failed';
        $row = $this->report('drills', $this->drillBody(['checks' => $checks, 'notes' => "Restored with postgres://owner:Sup3rS3cret@scratch/db\nBearer eyJhbGciOi.eyJzdWIi.c2lnbmF0dXJl"]))
            ->assertCreated()->json('data');
        $this->assertStringNotContainsString('Sup3rS3cret', (string) $row['notes']);
        $this->assertStringNotContainsString('eyJhbGciOi', (string) $row['notes']);
        $this->assertStringNotContainsString('supersecretvalue123', (string) $row['checks'][0]['detail']);
    }

    public function test_status_snapshot_stored_and_older_ignored(): void
    {
        $now = CarbonImmutable::now();
        $this->report('status', $this->statusBody())->assertStatus(202);
        $this->assertSame(1, BackupStatusReport::query()->count());
        $this->report('status', $this->statusBody(['reported_at' => $now->subMinutes(15)->toIso8601ZuluString()]))->assertStatus(202);
        $this->report('status', $this->statusBody())->assertStatus(202); // same time again
        $this->assertSame(1, BackupStatusReport::query()->count());
        $this->report('status', $this->statusBody(['reported_at' => $now->addMinute()->toIso8601ZuluString()]))->assertStatus(202);
        $this->assertSame(2, BackupStatusReport::query()->count());
        $row = BackupStatusReport::query()->orderByDesc('reported_at')->first();
        $this->assertSame('00000001000000A3000000C1', $row->archiver['last_archived_wal']);
        $this->assertTrue($row->encrypted);
        $this->assertSame(9_234_567_890, $row->repo_size_bytes);
    }

    public function test_status_validation_per_field(): void
    {
        $cases = [
            'reported_at' => [['reported_at' => CarbonImmutable::now()->addHour()->toIso8601ZuluString()], ['reported_at' => 'nope']],
            'repository' => [['repository' => null]],
            'repository.size_bytes' => [['repository' => ['size_bytes' => -1, 'full_count' => 1, 'differential_count' => 1, 'wal_size_bytes' => 1, 'encrypted' => true]]],
            'repository.encrypted' => [['repository' => ['size_bytes' => 1, 'full_count' => 1, 'differential_count' => 1, 'wal_size_bytes' => 1]]],
            'archiver.last_archived_wal' => [['archiver' => ['last_archived_wal' => '00000001000000a3000000c1']], ['archiver' => ['last_archived_wal' => 'short']]],
            'archiver.archive_mode' => [['archiver' => ['archive_mode' => 'maybe']]],
            'archiver.failed_count' => [['archiver' => ['failed_count' => -1]]],
            'reporter' => [['reporter' => 'db/1']],
        ];
        foreach ($cases as $field => $variants) {
            foreach ($variants as $override) {
                $this->report('status', $override + $this->statusBody())->assertStatus(422)->assertJsonValidationErrors([$field], 'error.details');
            }
        }
        $this->report('status', ['archiver' => null] + $this->statusBody())->assertStatus(202);
    }

    public function test_limiter_60_per_minute_per_ip(): void
    {
        RateLimiter::clear('backup-report:127.0.0.1');
        for ($i = 0; $i < 60; $i++) {
            $this->report('runs', [], 'wrong')->assertStatus(401);
        }
        $this->report('runs', $this->runBody())->assertStatus(429)->assertJsonPath('error.code', 'rate_limited');
        $this->assertSame(0, BackupRun::query()->count());
    }

    public function test_log_line_never_carries_the_body_or_token(): void
    {
        $file = $this->captureJsonLog();
        $this->report('runs', $this->runBody(['status' => 'failed', 'error' => 'boom unique-error-text-123']))->assertCreated();
        $lines = $this->linesWithMessage($file, 'backup.reported');
        $this->assertCount(1, $lines);
        $raw = (string) file_get_contents($file);
        $this->assertStringNotContainsString('unique-error-text-123', $raw);
        $this->assertStringNotContainsString(self::TOKEN, $raw);
        $this->assertSame('full', $lines[0]['context']['kind'] ?? $lines[0]['kind'] ?? null);
    }

    /** @return array<string, array{0: string, 1: string}> */
    public static function secretShapes(): array
    {
        $passphrase = 'q7Zt+pLw3/XcVb9NmKj2HgFdSaPoIuYtReWq1AsDfGhJkLzXcVbNm5QwErTyUiOp'; // 64 base64 characters
        $pw = 'Hunter2pw';

        return [
            'url, empty user' => ["connect redis://:{$pw}@cache:6379/0 failed", $pw],
            'url, slash in password' => ["postgres://u:a/{$pw}@db-1/storeplix", $pw],
            'url, at in password (tail)' => ["postgres://u:first@{$pw}@db-1/storeplix", $pw],
            'url, at in user' => ["postgres://me@srv:{$pw}@db-1/storeplix", $pw],
            'json' => ['{"user":"app","password":"'.$pw.'","host":"db-1"}', $pw],
            'json, escaped quote in value' => ['{"password":"a\\"'.$pw.'"}', $pw],
            'json inside json' => ['{\\"password\\":\\"two '.$pw.'\\"}', $pw],
            'php array' => ["['password' => 'two {$pw}']", $pw],
            'option, space' => ["psql --password {$pw} --host db-1", $pw],
            'option, equals' => ["psql --password=a,{$pw} --host db-1", $pw],
            'header, bearer' => ["LABEL_TOKEN: Bearer {$pw}", $pw],
            'header, basic' => ["LABEL_TOKEN: Basic {$pw}", $pw],
            'passphrase, bare' => ["wrong passphrase {$passphrase} given", $passphrase],
            'passphrase, after =' => ["X={$passphrase}", $passphrase],
            'control character inside a key word' => ["pass\x01word={$pw}", $pw],
        ];
    }

    #[DataProvider('secretShapes')]
    public function test_every_secret_shape_is_redacted(string $text, string $secret): void
    {
        $clean = (string) BackupText::clean($text, 500);
        $this->assertStringNotContainsString($secret, $clean);
        $this->assertStringContainsString('[redacted]', $clean);
        // also when the secret sits across the truncation point: redact first, then cut
        $cut = (string) BackupText::clean(str_repeat('x ', 45).$text, 100);
        $this->assertStringNotContainsString(substr($secret, 0, 5), $cut);
    }

    public function test_ordinary_text_stays_readable(): void
    {
        foreach ([
            'ERROR: [082]: WAL segment 00000001000000A3000000B9 was not archived before the 60000ms timeout',
            'ERROR: [037]: backup command requires option: repo1-cipher-pass',
            "unable to load info file '/backup/storeplix/backup.info'",
            'new backup label = 20261129-200001F_20261130-200001D',
            'git 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
            'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
            'GET https://s3.example.com:9000/bucket/archive?list=1 returned 503',
            'ops@example.com, see https://s3.example.com/bucket',
            'FATAL: password authentication failed for user "storeplix"',
            '/var/lib/pgbackrest/archive/storeplix/16-1/0000000100000000/000000010000000000000003',
            'psql --no-password --host db-1: 11 checks passed: ok',
        ] as $text) {
            $this->assertSame($text, BackupText::clean($text, 500));
        }
    }

    public function test_redaction_fails_closed_and_stays_fast(): void
    {
        $start = hrtime(true);
        foreach (['secretkeypass', 'key', 'a://b:', '--key', 'password="', '\\', 'password=\\"', 'A'] as $unit) {
            BackupText::clean(str_repeat($unit, intdiv(2000, strlen($unit))), 200);
        }
        $this->assertLessThan(2.0, (hrtime(true) - $start) / 1e9);

        $limits = ['pcre.backtrack_limit' => ini_get('pcre.backtrack_limit'), 'pcre.jit' => ini_get('pcre.jit')];
        ini_set('pcre.jit', '0');
        ini_set('pcre.backtrack_limit', '1');
        try {
            $clean = BackupText::clean('notes: zz password=Hunter2pw zz', 200);
        } finally {
            foreach ($limits as $key => $value) {
                ini_set($key, (string) $value);
            }
        }
        $this->assertSame('[redacted]', $clean, 'a pattern that cannot run redacts everything');
    }

    public function test_started_at_is_at_most_7_days_before_finished_at(): void
    {
        $finish = CarbonImmutable::now()->subMinute();
        $z = fn (CarbonImmutable $t) => $t->toIso8601ZuluString();
        foreach (['runs', 'drills'] as $path) {
            $send = fn (CarbonImmutable $start, string $id) => $this->report($path, ['run_id' => 'span:'.$path.':'.$id, 'started_at' => $z($start), 'finished_at' => $z($finish),
                'target_time' => $z($start->subHour())] + ($path === 'runs' ? $this->runBody() : $this->drillBody()));
            $send($finish->subSeconds(7 * 86400), 'exact')->assertCreated();
            $send($finish->subSeconds(7 * 86400 + 1), 'over')->assertStatus(422)->assertJsonPath('error.code', 'validation_failed')
                ->assertJsonValidationErrors(['started_at'], 'error.details');
            // QA: year 1000 overflowed the int column (500 on Postgres)
            foreach (['1000-01-01T00:00:00Z', '1970-01-01T00:00:00Z', '0000-01-01T00:00:00Z'] as $i => $old) {
                $this->report($path, ['run_id' => "span:{$path}:old-{$i}", 'started_at' => $old, 'target_time' => $old] + ($path === 'runs' ? $this->runBody() : $this->drillBody()))
                    ->assertStatus(422)->assertJsonValidationErrors(['started_at'], 'error.details');
            }
        }
        $this->assertSame(1, BackupRun::query()->count());
        $this->assertSame(1, RestoreDrill::query()->count());
    }

    public function test_times_must_be_rfc3339_and_text_single_line(): void
    {
        $this->report('runs', $this->runBody(['finished_at' => 'now']))->assertStatus(422)->assertJsonValidationErrors(['finished_at'], 'error.details');
        foreach (['0000-01-01T00:00:00Z', '20000-01-01T00:00:00Z', '2026-11-29', '2026-02-30T00:00:00Z', 'yesterday'] as $bad) {
            $this->report('drills', $this->drillBody(['target_time' => $bad]))->assertStatus(422)->assertJsonValidationErrors(['target_time'], 'error.details');
            $this->report('status', $this->statusBody(['earliest_recovery_at' => $bad]))->assertStatus(422)->assertJsonValidationErrors(['earliest_recovery_at'], 'error.details');
            $this->report('status', $this->statusBody(['archiver' => ['last_failed_at' => $bad]]))->assertStatus(422)->assertJsonValidationErrors(['archiver.last_failed_at'], 'error.details');
        }
        $this->report('runs', $this->runBody(['tool_version' => "2.5\0x"]))->assertStatus(422)->assertJsonValidationErrors(['tool_version'], 'error.details');
        $this->report('drills', $this->drillBody(['release' => "ab\0c"]))->assertStatus(422)->assertJsonValidationErrors(['release'], 'error.details');
        // offsets and fractions are RFC 3339 too
        $this->report('runs', $this->runBody(['finished_at' => CarbonImmutable::now()->subMinute()->setTimezone('Asia/Dhaka')->format('Y-m-d\TH:i:s.vP')]))->assertCreated();
    }

    /** S7: a numeric string is not an integer, so it cannot slip past the sign and sum rules. */
    public function test_integers_must_be_json_integers(): void
    {
        foreach (['-5', '5', 5.5, true] as $bad) {
            $this->report('runs', $this->runBody(['size_bytes' => $bad]))->assertStatus(422)->assertJsonValidationErrors(['size_bytes'], 'error.details');
        }
        foreach (['restore_seconds', 'wal_replay_seconds', 'verify_seconds', 'total_seconds'] as $key) {
            $this->report('drills', $this->drillBody(['durations' => [$key => '1000'] + ['total_seconds' => 1000]]))
                ->assertStatus(422)->assertJsonValidationErrors(["durations.{$key}"], 'error.details');
        }
        foreach (['size_bytes', 'full_count', 'differential_count', 'wal_size_bytes'] as $key) {
            $this->report('status', $this->statusBody(['repository' => [$key => '3'] + $this->statusBody()['repository']]))
                ->assertStatus(422)->assertJsonValidationErrors(["repository.{$key}"], 'error.details');
        }
        $this->report('status', $this->statusBody(['repository' => ['full_count' => 2147483648] + $this->statusBody()['repository']]))->assertStatus(422);
        $this->report('status', $this->statusBody(['archiver' => ['failed_count' => '3']]))->assertStatus(422)->assertJsonValidationErrors(['archiver.failed_count'], 'error.details');
        $this->assertSame(0, BackupRun::query()->count() + RestoreDrill::query()->count() + BackupStatusReport::query()->count());
        $this->report('runs', $this->runBody(['size_bytes' => PHP_INT_MAX]))->assertCreated()->assertJsonPath('data.size_bytes', PHP_INT_MAX);
    }

    /** A5: only a drill with every mandatory check counts as passed. */
    public function test_an_incomplete_passed_drill_is_stored_as_failed_and_stays_overdue(): void
    {
        $this->monitorBackups();
        $this->addRun('full', 'succeeded', 3600);
        $this->addSnapshot(60);
        $this->addDrill('passed', 41);
        $overdue = fn () => app(AlertRules::class)->compute()['restore_drill_overdue']['state'];
        $this->assertSame('firing', $overdue());
        $all = $this->drillBody()['checks'];
        $without = fn (string $key) => array_values(array_filter($all, fn (array $c) => $c['key'] !== $key));

        $file = $this->captureJsonLog();
        $body = $this->drillBody(['run_id' => 'drill:no-checks', 'checks' => [], 'notes' => 'unique-note-text-77']);
        $first = $this->report('drills', $body)->assertCreated()
            ->assertJsonPath('data.result', 'failed')->assertJsonPath('data.checks_passed', 1)->assertJsonPath('data.checks_total', 1);
        $this->assertSame(['within_rto'], array_column($first->json('data.checks'), 'key'), 'no made-up rows');
        $this->report('drills', $body)->assertOk()->assertJsonPath('data.result', 'failed');
        $this->assertSame($first->json('data'), $this->report('drills', $this->drillBody(['run_id' => 'drill:no-checks']))->assertOk()->json('data'), 'a complete replay changes nothing');
        $this->assertCount(1, $this->linesWithMessage($file, 'backup.drill_incomplete'));
        $this->assertStringNotContainsString('unique-note-text-77', (string) file_get_contents($file));

        foreach (array_diff(array_keys(RestoreDrill::CHECKS), ['media_references_resolve', 'within_rto']) as $key) {
            $this->report('drills', $this->drillBody(['run_id' => 'drill:missing:'.$key, 'checks' => $without($key)]))
                ->assertCreated()->assertJsonPath('data.result', 'failed')->assertJsonPath('data.checks_passed', 11)->assertJsonPath('data.checks_total', 11);
        }
        $this->assertSame('firing', $overdue(), 'incomplete drills do not clear the rule');

        $this->report('drills', $this->drillBody(['run_id' => 'drill:no-media', 'checks' => $without('media_references_resolve')]))
            ->assertCreated()->assertJsonPath('data.result', 'passed')->assertJsonPath('data.checks_total', 11);
        $this->assertSame('ok', $overdue());
    }

    /** A8: a drill number already taken is never reported as a replay (200) or as a missing row (404). */
    public function test_a_drill_number_conflict_is_not_a_replay(): void
    {
        $db = DB::connection();
        if ($db->getDriverName() === 'pgsql') {
            $taken = (int) $this->report('drills', $this->drillBody(['run_id' => 'drill:number:1']))->assertCreated()->json('data.number');
            // A sequence one behind the table (e.g. after a bad restore): the next free number is used.
            // RLS: the app role may not setval(); the admin role may insert the colliding row.
            $this->platformTable('restore_drills')->insert(['id' => strtolower((string) Str::ulid()), 'run_id' => 'drill:number:2', 'number' => $taken + 1]
                + (array) $this->platformTable('restore_drills')->where('number', $taken)->first());
            $this->report('drills', $this->drillBody(['run_id' => 'drill:number:3']))->assertCreated()->assertJsonPath('data.number', $taken + 2);

            return;
        }
        // sqlite numbers are max + 1, so force every attempt to collide: an error, not a 404 or a 200.
        $this->report('drills', $this->drillBody(['run_id' => 'drill:number:1']))->assertCreated();
        DB::statement('create trigger drill_number_taken before insert on restore_drills begin select raise(abort, \'UNIQUE constraint failed: restore_drills.number\'); end');
        $this->assertThrows(fn () => app(BackupReports::class)->drill($this->drillBody(['run_id' => 'drill:number:2'])), UniqueConstraintViolationException::class);
        $this->report('drills', $this->drillBody(['run_id' => 'drill:number:2']))->assertStatus(500);
        $this->assertSame(1, RestoreDrill::query()->count());
    }

    /** Postgres race: different drills at once → one row and one number each. */
    #[Group('race')]
    public function test_concurrent_drills_with_different_run_ids_get_distinct_numbers(): void
    {
        $this->requirePostgresRace();
        try {
            $body = $this->drillBody();
            $results = $this->parallel(6, fn (int $i) => $this->report('drills', ['run_id' => 'drill:race:number:'.$i] + $body)->status());
            $this->assertSame(array_fill(0, 6, 201), $results);
            $rows = $this->platformTable('restore_drills')->get(['run_id', 'number']);
            $this->assertCount(6, $rows);
            $this->assertCount(6, $rows->pluck('run_id')->unique());
            $this->assertCount(6, $rows->pluck('number')->unique());
        } finally {
            $this->raceCleanup();
        }
    }

    /** Postgres race (S367): the same run and drill reported concurrently → one row each. */
    #[Group('race')]
    public function test_concurrent_replays_store_one_row(): void
    {
        $this->requirePostgresRace();
        try {
            $run = $this->runBody();
            $drill = $this->drillBody();
            $results = $this->parallel(6, fn (int $i) => $this->report($i % 2 === 0 ? 'runs' : 'drills', $i % 2 === 0 ? $run : $drill)->status());
            $this->assertSame(1, count(array_filter($results, fn ($s, $i) => $i % 2 === 0 && $s === 201, ARRAY_FILTER_USE_BOTH)), json_encode($results));
            $this->assertSame(1, count(array_filter($results, fn ($s, $i) => $i % 2 === 1 && $s === 201, ARRAY_FILTER_USE_BOTH)), json_encode($results));
            $this->assertSame([], array_values(array_diff($results, [200, 201])));
            $this->assertSame(1, $this->platformTable('backup_runs')->count());
            $this->assertSame(1, $this->platformTable('restore_drills')->count());
        } finally {
            $this->raceCleanup();
        }
    }
}
