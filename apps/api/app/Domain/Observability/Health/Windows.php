<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Support\Observability\Keys;
use App\Support\Observability\Metrics\Histogram;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;

/**
 * Reads the per-minute windows written by MetricsRegistry (PHASE-9A §4.3): `obs:http:{minute}` (n, e = 5xx, b:{le},
 * s) and `obs:prov:{provider}:{minute}` (n, ok, err, to, b:{le}). Minutes are UTC; "last N minutes" includes the
 * current minute.
 */
final class Windows
{
    public function __construct(private readonly ObservabilityStore $store) {}

    /**
     * @return array<string, array{n: int, e: int, err: int, to: int, counts: array<string, int>}> minute → window (oldest first)
     */
    public function httpMinutes(int $minutes, ?CarbonImmutable $now = null): array
    {
        return $this->read(fn (string $m) => Keys::httpWindow($m), $minutes, $now);
    }

    /** @return array<string, array{n: int, e: int, err: int, to: int, counts: array<string, int>}> */
    public function providerMinutes(string $provider, int $minutes, ?CarbonImmutable $now = null): array
    {
        return $this->read(fn (string $m) => Keys::providerWindow($provider, $m), $minutes, $now);
    }

    /**
     * Minutes between two instants (inclusive), for the rollup.
     *
     * @return array<string, array{n: int, e: int, err: int, to: int, counts: array<string, int>}>
     */
    public function range(?string $provider, CarbonImmutable $from, CarbonImmutable $to): array
    {
        $minutes = [];
        for ($m = $from->utc()->startOfMinute(); $m <= $to; $m = $m->addMinute()) {
            $minutes[] = Keys::minute($m);
        }

        return $this->fetch(fn (string $m) => $provider === null ? Keys::httpWindow($m) : Keys::providerWindow($provider, $m), $minutes);
    }

    /**
     * @param  array<string, array{n: int, e: int, err: int, to: int, counts: array<string, int>}>  $windows
     * @return array{n: int, e: int, err: int, to: int, counts: array<string, int>}
     */
    public static function sum(array $windows): array
    {
        $total = ['n' => 0, 'e' => 0, 'err' => 0, 'to' => 0, 'counts' => []];
        foreach ($windows as $w) {
            foreach (['n', 'e', 'err', 'to'] as $f) {
                $total[$f] += $w[$f];
            }
            foreach ($w['counts'] as $le => $c) {
                $total['counts'][$le] = ($total['counts'][$le] ?? 0) + $c;
            }
        }

        return $total;
    }

    /** @param array{counts: array<string, int>} $window */
    public static function p95Http(array $window): ?int
    {
        return Histogram::quantileMs($window['counts'], Histogram::HTTP_BUCKETS);
    }

    /** @param array{counts: array<string, int>} $window */
    public static function p95Provider(array $window): ?int
    {
        return Histogram::quantileMs($window['counts'], Histogram::PROVIDER_BUCKETS);
    }

    /**
     * @param  callable(string): string  $key
     * @return array<string, array{n: int, e: int, err: int, to: int, counts: array<string, int>}>
     */
    private function read(callable $key, int $minutes, ?CarbonImmutable $now): array
    {
        $now = ($now ?? CarbonImmutable::now())->utc()->startOfMinute();
        $list = [];
        for ($i = $minutes - 1; $i >= 0; $i--) {
            $list[] = Keys::minute($now->subMinutes($i));
        }

        return $this->fetch($key, $list);
    }

    /**
     * @param  callable(string): string  $key
     * @param  list<string>  $minutes
     * @return array<string, array{n: int, e: int, err: int, to: int, counts: array<string, int>}>
     */
    private function fetch(callable $key, array $minutes): array
    {
        $keys = [];
        foreach ($minutes as $m) {
            $keys[$key($m)] = $m;
        }
        $out = [];
        foreach ($this->store->hashes(array_keys($keys)) as $k => $hash) {
            $counts = [];
            foreach ($hash as $field => $value) {
                if (str_starts_with($field, 'b:')) {
                    $counts[substr($field, 2)] = (int) $value;
                }
            }
            $out[$keys[$k]] = ['n' => (int) ($hash['n'] ?? 0), 'e' => (int) ($hash['e'] ?? 0), 'err' => (int) ($hash['err'] ?? 0),
                'to' => (int) ($hash['to'] ?? 0), 'counts' => $counts];
        }

        return $out;
    }
}
