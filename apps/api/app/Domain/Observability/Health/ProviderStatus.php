<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use Carbon\CarbonImmutable;

/**
 * PHASE-9A P9A-18 (recomputed every minute from the passive windows):
 *  - down: the 3 most recent minutes with ≥ 3 calls in the last 15 min each had ≥ 50 % error + timeout;
 *  - degraded: the last 5 min (≥ 5 calls) had ≥ 10 % error + timeout, or p95 above the provider's slow threshold;
 *  - operational: ≥ 1 call in the last 30 min;
 *  - unknown: "No calls in 30 min".
 * Card metrics: p95 (1 h), error rate (1 h), calls (1 h).
 */
final class ProviderStatus
{
    public function __construct(private readonly Windows $windows) {}

    public static function slowMs(string $provider): int
    {
        $slow = (array) config('observability.providers.slow_ms', []);

        return (int) ($slow[$provider] ?? $slow['default'] ?? 3000);
    }

    /** @return array{status: string, reason: string|null, metrics: array<string, mixed>} */
    public function evaluate(string $provider, ?CarbonImmutable $now = null): array
    {
        $c = (array) config('observability.providers');
        $hour = $this->windows->providerMinutes($provider, 60, $now);
        $minutes = array_values($hour);
        $count = count($minutes);
        $last = fn (int $n) => array_slice($minutes, max(0, $count - $n));

        $h = Windows::sum($hour);
        $metrics = [
            'calls_1h' => $h['n'],
            'p95_ms_1h' => Windows::p95Provider($h),
            'error_rate_bp_1h' => $h['n'] > 0 ? (int) round(($h['err'] + $h['to']) / $h['n'] * 10000) : null,
        ];

        // down
        $busy = array_values(array_filter($last((int) ($c['down_lookback_minutes'] ?? 15)), fn (array $w) => $w['n'] >= (int) ($c['down_min_calls'] ?? 3)));
        $needed = (int) ($c['down_windows'] ?? 3);
        if (count($busy) >= $needed) {
            $recent = array_slice($busy, -$needed);
            $failing = array_filter($recent, fn (array $w) => ($w['err'] + $w['to']) / $w['n'] >= (float) ($c['down_error_ratio'] ?? 0.5));
            if (count($failing) === $needed) {
                $s = Windows::sum($recent);
                $timeouts = $s['to'] >= $s['err'];

                return ['status' => 'down', 'reason' => $timeouts ? 'Timeouts on '.self::pct($s['to'] + $s['err'], $s['n']).' of calls'
                    : 'Errors on '.self::pct($s['err'] + $s['to'], $s['n']).' of calls', 'metrics' => $metrics];
            }
        }

        // degraded
        $five = Windows::sum($last((int) ($c['degraded_window_minutes'] ?? 5)));
        if ($five['n'] >= (int) ($c['degraded_min_calls'] ?? 5)) {
            $ratio = ($five['err'] + $five['to']) / $five['n'];
            if ($ratio >= (float) ($c['degraded_error_ratio'] ?? 0.10)) {
                return ['status' => 'degraded', 'reason' => 'Errors '.self::pct($five['err'] + $five['to'], $five['n']), 'metrics' => $metrics];
            }
            $p95 = Windows::p95Provider($five);
            if ($p95 !== null && $p95 > self::slowMs($provider)) {
                return ['status' => 'degraded', 'reason' => 'p95 '.self::seconds($p95), 'metrics' => $metrics];
            }
        }

        $thirty = Windows::sum($last((int) ($c['unknown_after_minutes'] ?? 30)));
        if ($thirty['n'] > 0) {
            return ['status' => 'operational', 'reason' => null, 'metrics' => $metrics];
        }

        return ['status' => 'unknown', 'reason' => 'No calls in 30 min', 'metrics' => $metrics];
    }

    public static function pct(int $part, int $total): string
    {
        return $total > 0 ? rtrim(rtrim(number_format($part / $total * 100, 1, '.', ''), '0'), '.').' %' : '0 %';
    }

    public static function seconds(int $ms): string
    {
        return $ms >= 1000 ? rtrim(rtrim(number_format($ms / 1000, 1, '.', ''), '0'), '.').' s' : $ms.' ms';
    }
}
