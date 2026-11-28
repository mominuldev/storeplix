<?php

declare(strict_types=1);

namespace App\Support\Observability\Metrics;

/** PHASE-9A §4.3 bucket sets (seconds) and the quantile estimate Prometheus' `histogram_quantile` uses. */
final class Histogram
{
    public const HTTP_BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

    public const PROVIDER_BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

    /** Bucket label for a duration: the first `le` ≥ seconds, else `+Inf`. @param list<int|float> $buckets */
    public static function bucketFor(float $seconds, array $buckets): string
    {
        foreach ($buckets as $le) {
            if ($seconds <= $le) {
                return self::le($le);
            }
        }

        return '+Inf';
    }

    public static function le(int|float $le): string
    {
        return rtrim(rtrim(number_format((float) $le, 3, '.', ''), '0'), '.');
    }

    /**
     * q-quantile in milliseconds from NON-cumulative bucket counts (`le` label → count), linear inside the bucket; a
     * value in `+Inf` reports the highest finite bound. null without observations.
     *
     * @param  array<string, int>  $counts
     * @param  list<int|float>  $buckets
     */
    public static function quantileMs(array $counts, array $buckets, float $q = 0.95): ?int
    {
        $total = array_sum($counts);
        if ($total <= 0) {
            return null;
        }
        $rank = $q * $total;
        $cumulative = 0;
        $lower = 0.0;
        foreach ($buckets as $le) {
            $n = (int) ($counts[self::le($le)] ?? 0);
            if ($n > 0 && $cumulative + $n >= $rank) {
                $value = $lower + ((float) $le - $lower) * (($rank - $cumulative) / $n);

                return (int) round($value * 1000);
            }
            $cumulative += $n;
            $lower = (float) $le;
        }

        return (int) round(((float) end($buckets)) * 1000);
    }
}
