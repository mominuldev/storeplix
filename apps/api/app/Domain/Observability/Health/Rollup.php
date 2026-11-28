<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Domain\Observability\ObservabilityDb;
use Carbon\CarbonImmutable;
use Illuminate\Support\Str;

/**
 * PHASE-9A P9A-20 `health:rollup` (every 5 min): one `health_samples` row per tracked component for each finished
 * 5-minute bucket, backfilling up to 1 h of missed buckets (the minute data lives 2 h). Sample status: down if ≥ 3 of
 * its minutes were down, else degraded if any known minute was not operational, else operational; unknown without
 * known minutes. Upserted on (component, bucket_start): re-running is harmless.
 */
final class Rollup
{
    public const BUCKET = 300;

    public function __construct(private readonly HealthState $state, private readonly Windows $windows) {}

    public static function bucketStart(CarbonImmutable $at): CarbonImmutable
    {
        $ts = $at->getTimestamp();

        return CarbonImmutable::createFromTimestampUTC($ts - ($ts % self::BUCKET));
    }

    /** @return int buckets written */
    public function run(?CarbonImmutable $now = null): int
    {
        $now ??= CarbonImmutable::now();
        $latest = self::bucketStart($now)->subSeconds(self::BUCKET);
        $buckets = [];
        for ($b = $latest->subMinutes(55); $b <= $latest; $b = $b->addSeconds(self::BUCKET)) {
            $buckets[] = $b;
        }
        $tracked = ComponentCatalog::tracked();
        $have = ObservabilityDb::connection()->table('health_samples')
            ->where('bucket_start', '>=', $buckets[0])->where('bucket_start', '<=', $latest)
            ->groupBy('bucket_start')->selectRaw('bucket_start, count(*) as c')->pluck('c', 'bucket_start')
            ->mapWithKeys(fn ($c, $k) => [CarbonImmutable::parse((string) $k, 'UTC')->getTimestamp() => (int) $c])->all();

        $written = 0;
        foreach ($buckets as $bucket) {
            if (($have[$bucket->getTimestamp()] ?? 0) >= count($tracked) && ! $bucket->equalTo($latest)) {
                continue;
            }
            $rows = $this->rows($bucket, $tracked);
            if ($rows !== []) {
                $this->upsert($rows);
                $written++;
            }
        }

        return $written;
    }

    /**
     * @param  list<string>  $tracked
     * @return list<array<string, mixed>>
     */
    public function rows(CarbonImmutable $bucket, array $tracked): array
    {
        $end = $bucket->addSeconds(self::BUCKET - 60);
        $minutes = $this->state->minutes($bucket, $end);
        if (array_filter($minutes) === []) {
            return []; // nothing was checked in this bucket (e.g. older than the minute TTL)
        }
        $http = Windows::sum($this->windows->range(null, $bucket, $end));
        $rows = [];
        foreach ($tracked as $component) {
            $statuses = [];
            $values = [];
            foreach ($minutes as $states) {
                if (! isset($states[$component]) || $states[$component]['status'] === 'unknown') {
                    continue;
                }
                $statuses[] = $states[$component]['status'];
                $values[] = $states[$component]['metrics'];
            }
            $known = count($statuses);
            $down = count(array_filter($statuses, fn ($s) => $s === 'down'));
            $notOk = count(array_filter($statuses, fn ($s) => $s !== 'operational'));
            $status = match (true) {
                $known === 0 => 'unknown',
                $down >= 3 => 'down',
                $notOk > 0 => 'degraded',
                default => 'operational',
            };
            $row = [
                'component' => $component,
                'bucket_start' => $bucket,
                'status' => $status,
                'observations' => $known,
                'up_observations' => count(array_filter($statuses, fn ($s) => in_array($s, ['operational', 'degraded'], true))),
                'calls' => null,
                'errors' => null,
                'p95_ms' => null,
                'metrics' => self::metrics($component, $values, $notOk),
            ];
            if (ComponentCatalog::isProvider($component)) {
                $w = Windows::sum($this->windows->range($component, $bucket, $end));
                $row['calls'] = $w['n'];
                $row['errors'] = $w['err'] + $w['to'];
                $row['p95_ms'] = Windows::p95Provider($w);
            } elseif ($component === 'api') {
                $row['calls'] = $http['n'];
                $row['errors'] = $http['e'];
                $row['p95_ms'] = Windows::p95Http($http);
            } else {
                $row['p95_ms'] = self::avg($values, ['response_ms', 'query_ms', 'latency_ms']);
            }
            $rows[] = $row;
        }

        return $rows;
    }

    /** @param list<array<string, mixed>> $rows */
    public function upsert(array $rows): void
    {
        $now = CarbonImmutable::now();
        $payload = array_map(fn (array $r) => [
            'id' => strtolower((string) Str::ulid()),
            'component' => $r['component'],
            'bucket_start' => $r['bucket_start'],
            'status' => $r['status'],
            'observations' => $r['observations'],
            'up_observations' => $r['up_observations'],
            'calls' => $r['calls'],
            'errors' => $r['errors'],
            'p95_ms' => $r['p95_ms'],
            'metrics' => json_encode((object) $r['metrics']),
            'created_at' => $now,
        ], $rows);
        foreach (array_chunk($payload, 500) as $chunk) {
            ObservabilityDb::connection()->table('health_samples')->upsert($chunk, ['component', 'bucket_start'],
                ['status', 'observations', 'up_observations', 'calls', 'errors', 'p95_ms', 'metrics']);
        }
    }

    /**
     * @param  list<array<string, mixed>>  $values
     * @return array<string, int|float>
     */
    private static function metrics(string $component, array $values, int $notOk): array
    {
        $max = function (string $k) use ($values): int|float|null {
            $v = array_filter(array_column($values, $k), 'is_numeric');

            return $v === [] ? null : max($v);
        };
        $m = match (true) {
            str_starts_with($component, 'queue:') => ['jobs' => $max('jobs'), 'oldest_job_age_seconds' => $max('oldest_job_age_seconds')],
            $component === 'api' => ['requests_per_min' => $max('requests_per_min'), 'error_rate_bp' => $max('error_rate_bp')],
            $component === 'redis' => ['memory_ratio' => $max('memory_ratio')],
            $component === 'postgres' => ['connections_ratio' => $max('connections_ratio')],
            $component === 'scheduler' => ['missed_minutes' => $notOk],
            ComponentCatalog::isProvider($component) => ['error_rate_bp' => $max('error_rate_bp_1h')],
            default => [],
        };

        return array_filter($m, fn ($v) => $v !== null);
    }

    /** @param list<array<string, mixed>> $values @param list<string> $keys */
    private static function avg(array $values, array $keys): ?int
    {
        $nums = [];
        foreach ($values as $v) {
            foreach ($keys as $k) {
                if (isset($v[$k]) && is_numeric($v[$k])) {
                    $nums[] = (float) $v[$k];
                    break;
                }
            }
        }

        return $nums === [] ? null : (int) round(array_sum($nums) / count($nums));
    }
}
