<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Domain\Observability\Fake\FakeScenarios;
use App\Domain\Observability\Health\Checks\InternalChecks;
use Carbon\CarbonImmutable;
use Throwable;

/**
 * PHASE-9A §5.1 `health:check` (every minute): internal checks (each isolated), provider statuses from the passive
 * windows, the queue snapshot and queue components, then `obs:current`, the minute state and `obs:checked_at`. While a
 * `health:fake --hold` scenario is active (never in production) the scenario's provider windows are replayed for the
 * current minute and its internal and queue results stand in for the live checks.
 */
final class HealthChecker
{
    public function __construct(
        private readonly InternalChecks $checks,
        private readonly ProviderStatus $providers,
        private readonly QueueSnapshot $queues,
        private readonly HealthState $state,
        private readonly FakeScenarios $fake,
    ) {}

    /** @return array<string, array{status: string, reason: string|null, metrics: array<string, mixed>}> */
    public function run(?CarbonImmutable $now = null, ?string $forceScenario = null): array
    {
        $now ??= CarbonImmutable::now();
        $scenario = $forceScenario ?? $this->fake->held();
        if ($scenario !== null) {
            $this->fake->replayMinute($scenario, $now);
        }
        $heartbeat = null;
        try {
            $heartbeat = $this->state->heartbeat();
        } catch (Throwable) {
        }

        $states = [];
        foreach (ComponentCatalog::internal() as $key) {
            // `backups` always reads its tables (backups:fake writes demo rows of its own, P9B-23).
            $states[$key] = $scenario !== null && $key !== 'backups' ? $this->fake->internalState($scenario, $key) : $this->checks->run($key, $heartbeat);
        }
        foreach (ComponentCatalog::providers() as $key) {
            try {
                $states[$key] = $this->providers->evaluate($key, $now);
            } catch (Throwable) {
                $states[$key] = InternalChecks::state('unknown', 'No data');
            }
        }

        $snapshot = $scenario !== null ? $this->fake->queueSnapshot($scenario, $now) : $this->queues->take();
        foreach (ComponentCatalog::QUEUES as $name) {
            $q = $snapshot['queues'][$name] ?? [];
            $age = isset($q['oldest_job_age_seconds']) ? (int) $q['oldest_job_age_seconds'] : null;
            $status = ($q['jobs'] ?? null) === null ? 'unknown' : QueueSnapshot::componentStatus($age);
            $states['queue:'.$name] = InternalChecks::state($status,
                $status === 'degraded' ? 'Oldest job '.intdiv((int) $age, 60).' min' : null,
                ['jobs' => $q['jobs'] ?? null, 'oldest_job_age_seconds' => $age]);
        }

        try {
            $this->state->putQueues($snapshot);
            $this->state->write($states, $now);
        } catch (Throwable) {
            // store down: the summary falls back to samples (stale)
        }

        return $states;
    }
}
