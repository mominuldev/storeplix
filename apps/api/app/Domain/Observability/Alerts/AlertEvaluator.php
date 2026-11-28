<?php

declare(strict_types=1);

namespace App\Domain\Observability\Alerts;

use App\Domain\Observability\Health\HealthState;
use App\Domain\Observability\Incidents\IncidentService;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use App\Support\Observability\Keys;
use Carbon\CarbonImmutable;
use Throwable;

/**
 * PHASE-9A §6.2 `alerts:evaluate` (every minute, after health:check). Computes the rules into `obs:alerts`, then per
 * (rule, component):
 *  - firing and no open alert incident → open one (source alert, investigating, System, started_at = when the
 *    condition began; partial unique index, race safe) and mail on-call;
 *  - firing again on an open incident that had cleared → "Alert firing again", alert_cleared_at = null;
 *  - cleared on an open incident → "Alert cleared at …", alert_cleared_at = now. Never resolves (P9A-24).
 * Scheduler gap (P9A-25): a gap > 3 min since the evaluator's last run opens / annotates the `scheduler_heartbeat`
 * incident with started_at = the last run, then immediately posts "Alert cleared".
 */
final class AlertEvaluator
{
    public function __construct(
        private readonly AlertRules $rules,
        private readonly HealthState $state,
        private readonly IncidentService $incidents,
    ) {}

    /** @return array<string, array{state: string, since: string|null, components: array<string, string>, value: string|null}> */
    public function run(?CarbonImmutable $now = null): array
    {
        $now ??= CarbonImmutable::now();
        $store = $this->state->store();
        $lastRun = null;
        try {
            $raw = $store->get(Keys::EVALUATOR_LAST_RUN);
            $lastRun = is_numeric($raw) ? CarbonImmutable::createFromTimestampUTC((int) $raw) : null;
            $store->put(Keys::EVALUATOR_LAST_RUN, (string) $now->getTimestamp());
        } catch (Throwable) {
        }

        $previous = [];
        try {
            $previous = $this->state->alerts();
        } catch (Throwable) {
        }
        $computed = $this->rules->compute($now);
        $alerts = [];
        foreach ($computed as $rule => $result) {
            $before = $previous[$rule] ?? null;
            $since = is_array($before) && ($before['state'] ?? null) === $result['state'] && isset($before['since']) ? $before['since'] : $now->toIso8601ZuluString();
            $components = [];
            foreach ($result['components'] as $component => $value) {
                $components[$component] = (string) ($before['components'][$component] ?? $now->toIso8601ZuluString());
            }
            $alerts[$rule] = ['state' => $result['state'], 'since' => $since, 'components' => $components,
                'value' => $result['components'] !== [] ? (string) reset($result['components']) : null];
        }
        try {
            $this->state->putAlerts($alerts);
        } catch (Throwable) {
        }

        $this->apply($computed, $alerts);
        $this->schedulerGap($lastRun, $now);

        return $alerts;
    }

    /**
     * @param  array<string, array{state: string, components: array<string, string>}>  $computed
     * @param  array<string, array{state: string, since: string|null, components: array<string, string>, value: string|null}>  $alerts
     */
    private function apply(array $computed, array $alerts): void
    {
        foreach ($computed as $rule => $result) {
            foreach ($result['components'] as $component => $value) {
                $open = $this->openIncident($rule, $component);
                if ($open === null) {
                    $this->incidents->openFromAlert($rule, $component, $value, CarbonImmutable::parse($alerts[$rule]['components'][$component]));
                } elseif ($open->alert_cleared_at !== null) {
                    $this->incidents->systemUpdate($open, 'Alert firing again. '.$value, false);
                }
            }
        }
        // Cleared: open alert incidents whose rule computed (not no_data) and whose component no longer fires.
        $open = ObservabilityDb::query(Incident::class)->where('source', 'alert')->where('status', '<>', Incident::RESOLVED)
            ->whereNull('alert_cleared_at')->get();
        foreach ($open as $incident) {
            $result = $computed[$incident->alert_rule] ?? null;
            if ($result === null || $result['state'] === 'no_data' || isset($result['components'][$incident->alert_component])) {
                continue;
            }
            $now = CarbonImmutable::now();
            $this->incidents->systemUpdate($incident, 'Alert cleared at '.$now->format('H:i').' UTC.', true, $now);
        }
    }

    private function schedulerGap(?CarbonImmutable $lastRun, CarbonImmutable $now): void
    {
        $threshold = (int) (AlertRules::config('scheduler_heartbeat')['threshold'] ?? 180);
        if ($lastRun === null || $now->getTimestamp() - $lastRun->getTimestamp() <= $threshold) {
            return;
        }
        $gap = $now->getTimestamp() - $lastRun->getTimestamp();
        $text = 'Scheduler did not run for '.intdiv($gap, 60).' min (threshold '.intdiv($threshold, 60).' min).';
        $open = $this->openIncident('scheduler_heartbeat', 'scheduler');
        $incident = $open ?? $this->incidents->openFromAlert('scheduler_heartbeat', 'scheduler', $text, $lastRun)
            ?? $this->openIncident('scheduler_heartbeat', 'scheduler');
        if ($incident === null) {
            return;
        }
        if ($open !== null) {
            $this->incidents->systemUpdate($incident, $text, false, $now);
            $incident->refresh();
        }
        $this->incidents->systemUpdate($incident, 'Alert cleared at '.$now->format('H:i').' UTC (the scheduler is running again).', true, $now);
    }

    private function openIncident(string $rule, string $component): ?Incident
    {
        return ObservabilityDb::query(Incident::class)->where('source', 'alert')->where('alert_rule', $rule)
            ->where('alert_component', $component)->where('status', '<>', Incident::RESOLVED)->first();
    }
}
