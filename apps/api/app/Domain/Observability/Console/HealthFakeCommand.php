<?php

declare(strict_types=1);

namespace App\Domain\Observability\Console;

use App\Domain\Identity\Models\User;
use App\Domain\Observability\Alerts\AlertEvaluator;
use App\Domain\Observability\Fake\FakeScenarios;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Health\HealthChecker;
use App\Domain\Observability\Health\HealthReporter;
use App\Domain\Observability\Health\HealthState;
use App\Domain\Observability\Health\Rollup;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\Incidents\Models\IncidentUpdate;
use App\Domain\Observability\ObservabilityDb;
use App\Support\Observability\Keys;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Str;

/**
 * PHASE-9A P9A-32 `health:fake {--scenario=normal|degraded|outage} {--days=30} {--hold} {--clear}` — dev and Playwright
 * only (refused when APP_ENV=production, S362). Writes `--days` of 5-minute samples (with a few historic blips), the
 * last hour of provider windows, the queue snapshot, a heartbeat, the current state, alert states and two incidents.
 * `--hold` makes `health:check` replay the scenario every minute until `--clear`.
 */
class HealthFakeCommand extends Command
{
    protected $signature = 'health:fake {--scenario=normal : normal|degraded|outage} {--days=30 : days of samples} {--hold : keep replaying the scenario} {--clear : stop the hold and remove the fake data}';

    protected $description = 'Seed realistic health data for local demos and Playwright (never in production)';

    public function handle(FakeScenarios $fake, HealthChecker $checker, AlertEvaluator $evaluator, HealthState $state, ObservabilityStore $store): int
    {
        if ($this->laravel->environment('production')) {
            $this->error('health:fake is not allowed in production.');

            return self::FAILURE;
        }
        if ($this->option('clear')) {
            $fake->release();
            $store->forget(Keys::CURRENT, Keys::CHECKED_AT, Keys::QUEUES, Keys::ALERTS, Keys::PROBE_FAILURES, ...$this->windowKeys(CarbonImmutable::now()));
            ObservabilityDb::connection()->table('health_samples')->delete();
            $this->forgetOverview();
            $this->info('Hold released; samples and live health state and provider windows removed (incidents kept).');

            return self::SUCCESS;
        }
        $scenario = (string) $this->option('scenario');
        if (! in_array($scenario, FakeScenarios::SCENARIOS, true)) {
            $this->error('--scenario must be one of: '.implode(', ', FakeScenarios::SCENARIOS));

            return self::FAILURE;
        }
        $days = max(1, min(30, (int) $this->option('days')));
        $now = CarbonImmutable::now();

        $samples = $this->samples($fake, $scenario, $days, $now);
        // 30 days of samples can take minutes on a slow machine: replay the live windows against the clock as it is now,
        // or the newest windows lag behind and a provider reads "degraded" instead of "down".
        $now = CarbonImmutable::now();
        for ($i = 59; $i >= 0; $i--) {
            $fake->replayMinute($scenario, $now->subMinutes($i));
        }
        $state->beat($now);
        $checker->run($now, $scenario);
        $this->incidents($scenario, $now);
        $evaluator->run($now);
        $this->forgetOverview();

        if ($this->option('hold')) {
            $fake->hold($scenario);
            $this->info("Holding scenario \"{$scenario}\": health:check replays it every minute until `php artisan health:fake --clear`.");
        } else {
            $fake->release();
        }
        $this->info("Scenario \"{$scenario}\": {$samples} samples over {$days} day(s), provider windows, queues, alert states and incidents written.");

        return self::SUCCESS;
    }

    private function samples(FakeScenarios $fake, string $scenario, int $days, CarbonImmutable $now): int
    {
        $profile = $fake->sampleProfile($scenario);
        $end = Rollup::bucketStart($now);
        $start = $end->subDays($days);
        ObservabilityDb::connection()->table('health_samples')->where('bucket_start', '>=', $start)->delete();
        $created = $now;
        $rows = [];
        $count = 0;
        for ($b = $start; $b < $end; $b = $b->addSeconds(Rollup::BUCKET)) {
            $ageMinutes = (int) (($end->getTimestamp() - $b->getTimestamp()) / 60);
            foreach ($profile as $component => $p) {
                $status = self::historicStatus($scenario, $component, $ageMinutes);
                $p95 = $p['p95'];
                if ($p95 !== null) {
                    $p95 = (int) round($p95 * (0.85 + (crc32($component.$b->getTimestamp()) % 30) / 100) * ($status === 'operational' ? 1 : 2.6));
                }
                $errors = $p['errors'];
                if ($errors !== null && $status === 'down') {
                    $errors = (int) round(($p['calls'] ?? 0) * 0.6);
                }
                $rows[] = [
                    'id' => strtolower((string) Str::ulid()),
                    'component' => $component,
                    'bucket_start' => $b,
                    'status' => $status,
                    'observations' => 5,
                    'up_observations' => $status === 'down' ? 1 : 5,
                    'calls' => $p['calls'],
                    'errors' => $errors,
                    'p95_ms' => $p95,
                    'metrics' => $component === 'scheduler' ? '{"missed_minutes":'.($status === 'operational' ? 0 : 2).'}' : '{}',
                    'created_at' => $created,
                ];
                if (count($rows) >= 900) {
                    self::write($rows);
                    $count += count($rows);
                    $rows = [];
                }
            }
        }
        if ($rows !== []) {
            self::write($rows);
            $count += count($rows);
        }

        return $count;
    }

    /**
     * Upsert, not insert: a scheduled `health:check` can roll up a bucket between the delete above and these writes
     * (UNIQUE component + bucket_start); the fake wins (QA 9a).
     *
     * @param  list<array<string, mixed>>  $rows
     */
    private static function write(array $rows): void
    {
        ObservabilityDb::connection()->table('health_samples')->upsert($rows, ['component', 'bucket_start'],
            ['status', 'observations', 'up_observations', 'calls', 'errors', 'p95_ms', 'metrics']);
    }

    /** A few blips in history (deterministic), plus the scenario's current trouble in the last 40 minutes. */
    private static function historicStatus(string $scenario, string $component, int $ageMinutes): string
    {
        $recent = $ageMinutes <= 40;
        if ($recent && $scenario === 'degraded' && in_array($component, ['pathao', 'queue:tracking'], true)) {
            return 'degraded';
        }
        if ($recent && $scenario === 'outage') {
            if ($component === 'bkash') {
                return 'down';
            }
            if (in_array($component, ['steadfast', 'queue:notifications'], true)) {
                return 'degraded';
            }
        }
        $day = intdiv($ageMinutes, 1440);
        $minuteOfDay = $ageMinutes % 1440;
        $blips = [
            'steadfast' => [3, 600, 60, 'degraded'],
            'bkash' => [9, 900, 30, 'down'],
            'sms' => [5, 300, 45, 'degraded'],
            'api' => [12, 120, 15, 'degraded'],
            'meta' => [17, 1000, 90, 'degraded'],
            'redis' => [21, 700, 10, 'degraded'],
            'pathao' => [1, 500, 40, 'degraded'],
        ];
        if (isset($blips[$component])) {
            [$d, $from, $length, $status] = $blips[$component];
            if ($day === $d && $minuteOfDay >= $from && $minuteOfDay < $from + $length) {
                return $status;
            }
        }

        return 'operational';
    }

    private function incidents(string $scenario, CarbonImmutable $now): void
    {
        $staff = User::query()->whereIn('platform_role', ['super_admin', 'support'])->whereNull('platform_disabled_at')->orderBy('created_at')->first();
        $started = $now->subDays(3)->setTime(8, 5);
        $this->incident('Steadfast booking API returning 502s', 'sev2', ['steadfast', 'queue:default'], $staff, $started, [
            ['status_change', 'investigating', 'Bookings to Steadfast fail with 502 for about a third of shops. Checking their status page.', 0],
            ['status_change', 'identified', 'Steadfast confirmed a gateway problem on their side; retries are queued.', 12],
            ['note', 'identified', 'Asked Steadfast for an ETA on the support line.', 20],
            ['status_change', 'monitoring', 'Error rate back under 1 %. Watching the retry queue drain.', 40],
        ], ['resolved_after' => 55, 'impact_after' => 48, 'cause' => 'provider', 'summary' => 'Steadfast had a gateway outage; queued bookings retried successfully.']);

        if ($scenario === 'normal') {
            $this->incident('Slow storefront pages after deploy', 'sev3', ['storefront', 'api'], $staff, $now->subDays(6)->setTime(4, 40), [
                ['status_change', 'investigating', 'Storefront p95 doubled right after the 10:30 deploy.', 0],
                ['status_change', 'identified', 'A missing index on the new collection query. Hotfix on the way.', 9],
            ], ['resolved_after' => 31, 'impact_after' => 28, 'cause' => 'code_or_deploy', 'summary' => 'Added the missing index; p95 back to normal.']);
        } elseif ($scenario === 'degraded') {
            $this->incident('Pathao bookings slow (p95 above 4 s)', 'sev2', ['pathao'], $staff, $now->subMinutes(38), [
                ['status_change', 'investigating', 'Pathao booking calls are taking over 4 seconds; bookings still succeed.', 0],
                ['status_change', 'identified', 'Pathao reports high load on their order API. No action needed on our side yet.', 14],
            ], null);
        } else {
            $this->incident('bKash payments failing', 'sev1', ['bkash', 'queue:notifications'], $staff, $now->subMinutes(36), [
                ['status_change', 'investigating', 'Most bKash checkouts fail or time out. Shoppers see "Payment could not be started".', 0],
                ['update', 'investigating', 'Escalated to the bKash merchant desk; other gateways are working.', 10],
            ], null);
        }
    }

    /**
     * @param  list<string>  $components
     * @param  list<array{0: string, 1: string, 2: string, 3: int}>  $updates  kind, status, body, minutes after start
     * @param  array{resolved_after: int, impact_after: int, cause: string, summary: string}|null  $resolution
     */
    private function incident(string $title, string $severity, array $components, ?User $staff, CarbonImmutable $started, array $updates, ?array $resolution): void
    {
        if (ObservabilityDb::query(Incident::class)->where('title', $title)->exists()) {
            return;
        }
        ObservabilityDb::transaction(function () use ($title, $severity, $components, $staff, $started, $updates, $resolution): void {
            $db = ObservabilityDb::connection();
            $number = $db->getDriverName() === 'pgsql'
                ? (int) $db->selectOne("SELECT nextval('incident_number_seq') AS n")->n
                : ((int) $db->table('incidents')->max('number')) + 1;
            $status = 'investigating';
            $at = ['identified' => null, 'monitoring' => null];
            $last = $started;
            foreach ($updates as [$kind, $s, , $after]) {
                if ($kind === 'status_change') {
                    $status = $s;
                    if (isset($at[$s])) {
                        $at[$s] = $started->addMinutes($after);
                    }
                }
                $last = $started->addMinutes($after);
            }
            $incident = ObservabilityDb::make(Incident::class);
            $incident->forceFill([
                'id' => strtolower((string) Str::ulid()),
                'number' => $number,
                'title' => $title,
                'severity' => $severity,
                'status' => $resolution !== null ? Incident::RESOLVED : $status,
                'source' => 'manual',
                'components' => $components,
                'owner_id' => $staff?->id,
                'opened_by' => $staff?->id,
                'resolved_by' => $resolution !== null ? $staff?->id : null,
                'started_at' => $started,
                'identified_at' => $at['identified'],
                'monitoring_at' => $at['monitoring'],
                'resolved_at' => $resolution !== null ? $started->addMinutes($resolution['resolved_after']) : null,
                'impact_ended_at' => $resolution !== null ? $started->addMinutes($resolution['impact_after']) : null,
                'cause' => $resolution['cause'] ?? null,
                'resolution_summary' => $resolution['summary'] ?? null,
                'last_update_at' => $resolution !== null ? $started->addMinutes($resolution['resolved_after']) : $last,
                'revision' => count($updates) + ($resolution !== null ? 1 : 0),
            ])->save();
            if ($resolution !== null) {
                $updates[] = ['status_change', 'resolved', $resolution['summary'], $resolution['resolved_after']];
            }
            foreach ($updates as [$kind, $s, $body, $after]) {
                $u = ObservabilityDb::make(IncidentUpdate::class);
                $u->forceFill(['id' => strtolower((string) Str::ulid()), 'incident_id' => $incident->id, 'kind' => $kind, 'status' => $s,
                    'body' => $body, 'author_id' => $staff?->id, 'created_at' => $started->addMinutes($after)->addSeconds(count($updates))])->save();
            }
        });
    }

    /**
     * Provider and HTTP minute windows of the last 130 minutes: the scenario writes 60 and status reads up to 2 h, so
     * `--clear` must drop them or the previous scenario keeps deciding provider status (P9A-QA-1).
     *
     * @return list<string>
     */
    private function windowKeys(CarbonImmutable $now): array
    {
        $keys = [];
        for ($m = 0; $m <= 130; $m++) {
            $t = $now->subMinutes($m);
            $keys[] = Keys::httpWindow($t);
            foreach (ComponentCatalog::providers() as $provider) {
                $keys[] = Keys::providerWindow($provider, $t);
            }
        }

        return $keys;
    }

    private function forgetOverview(): void
    {
        foreach (array_keys(HealthReporter::RANGES) as $range) {
            Cache::forget('obs:overview:'.$range);
        }
    }
}
