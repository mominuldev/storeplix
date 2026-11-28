<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Support\Observability\Keys;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Carbon\CarbonInterface;

/**
 * PHASE-9A §5.1: the live health state in the shared store — `obs:current` (component → state JSON), `obs:checked_at`,
 * per-minute states (`obs:minute:{yyyymmddHHii}`, TTL 2 h), the queue snapshot, the scheduler heartbeat and the alert
 * hash. A state is `{status, reason, metrics, checked_at}`; reasons are fixed strings (never exception text, P9A-33).
 */
final class HealthState
{
    public function __construct(private readonly ObservabilityStore $store) {}

    public function store(): ObservabilityStore
    {
        return $this->store;
    }

    /** @param array<string, array{status: string, reason: string|null, metrics: array<string, mixed>}> $states */
    public function write(array $states, CarbonImmutable $at): void
    {
        $encoded = [];
        foreach ($states as $component => $state) {
            $encoded[$component] = (string) json_encode($state + ['checked_at' => $at->toIso8601ZuluString()]);
        }
        $ttl = (int) config('observability.window_ttl_seconds', 7200);
        $this->store->putHash(Keys::CURRENT, $encoded);
        $this->store->putHash(Keys::minuteStates($at), $encoded, $ttl);
        $this->store->put(Keys::CHECKED_AT, (string) $at->getTimestamp());
    }

    /** @return array<string, array{status: string, reason: string|null, metrics: array<string, mixed>, checked_at?: string}> */
    public function current(): array
    {
        return self::decode($this->store->hash(Keys::CURRENT));
    }

    public function checkedAt(): ?CarbonImmutable
    {
        $ts = $this->store->get(Keys::CHECKED_AT);

        return is_numeric($ts) ? CarbonImmutable::createFromTimestampUTC((int) $ts) : null;
    }

    /**
     * Minute states between two minutes (inclusive), oldest first.
     *
     * @return array<string, array<string, array{status: string, reason: string|null, metrics: array<string, mixed>}>> minute → component → state
     */
    public function minutes(CarbonInterface $from, CarbonInterface $to): array
    {
        $keys = [];
        for ($m = CarbonImmutable::instance($from)->utc()->startOfMinute(); $m <= $to; $m = $m->addMinute()) {
            $keys[Keys::minuteStates($m)] = Keys::minute($m);
        }
        $out = [];
        foreach ($this->store->hashes(array_keys($keys)) as $key => $hash) {
            $out[$keys[$key]] = self::decode($hash);
        }

        return $out;
    }

    /** @param array<string, mixed> $snapshot */
    public function putQueues(array $snapshot): void
    {
        $this->store->put(Keys::QUEUES, (string) json_encode($snapshot));
    }

    /** @return array<string, mixed>|null */
    public function queues(): ?array
    {
        $raw = $this->store->get(Keys::QUEUES);
        $value = is_string($raw) ? json_decode($raw, true) : null;

        return is_array($value) ? $value : null;
    }

    public function beat(?CarbonImmutable $at = null): void
    {
        $this->store->put(Keys::HEARTBEAT, (string) ($at ?? CarbonImmutable::now())->getTimestamp());
    }

    public function heartbeat(): ?CarbonImmutable
    {
        $ts = $this->store->get(Keys::HEARTBEAT);

        return is_numeric($ts) ? CarbonImmutable::createFromTimestampUTC((int) $ts) : null;
    }

    /** @param array<string, mixed> $alerts */
    public function putAlerts(array $alerts): void
    {
        $this->store->put(Keys::ALERTS, (string) json_encode($alerts));
    }

    /** @return array<string, array{state: string, since: string|null, components: array<string, string>, value: string|null}> */
    public function alerts(): array
    {
        $raw = $this->store->get(Keys::ALERTS);
        $value = is_string($raw) ? json_decode($raw, true) : null;

        return is_array($value) ? $value : [];
    }

    /**
     * @param  array<string, string>  $hash
     * @return array<string, array{status: string, reason: string|null, metrics: array<string, mixed>, checked_at?: string}>
     */
    private static function decode(array $hash): array
    {
        $out = [];
        foreach ($hash as $component => $json) {
            $state = json_decode($json, true);
            if (is_array($state) && isset($state['status'])) {
                $out[$component] = ['status' => (string) $state['status'], 'reason' => $state['reason'] ?? null,
                    'metrics' => is_array($state['metrics'] ?? null) ? $state['metrics'] : []] + (isset($state['checked_at']) ? ['checked_at' => (string) $state['checked_at']] : []);
            }
        }

        return $out;
    }
}
