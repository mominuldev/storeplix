<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Domain\Observability\ObservabilityDb;
use Carbon\CarbonImmutable;

/**
 * PHASE-9A P9A-20 maths on `health_samples` (aggregated in SQL; never one row per sample in PHP):
 *  - uptime % = (operational + degraded) / known samples in the range, one decimal; null = no data;
 *  - sparkline = 24 equal slices of the range: worst status and mean p95 per slice;
 *  - platform uptime = share of 5-minute buckets where API, storefront, PostgreSQL and Redis were all up.
 */
final class SampleStats
{
    public const SLICES = 24;

    /**
     * @param  list<string>  $components
     * @return array<string, float|null>
     */
    public function uptime(array $components, CarbonImmutable $from, CarbonImmutable $to): array
    {
        $rows = ObservabilityDb::connection()->table('health_samples')
            ->whereIn('component', $components)->where('bucket_start', '>=', $from)->where('bucket_start', '<', $to)
            ->groupBy('component', 'status')->selectRaw('component, status, count(*) as c')->get();
        $known = [];
        $up = [];
        foreach ($rows as $r) {
            if ($r->status === 'unknown') {
                continue;
            }
            $known[$r->component] = ($known[$r->component] ?? 0) + (int) $r->c;
            if (in_array($r->status, ['operational', 'degraded'], true)) {
                $up[$r->component] = ($up[$r->component] ?? 0) + (int) $r->c;
            }
        }
        $out = [];
        foreach ($components as $c) {
            $out[$c] = ($known[$c] ?? 0) > 0 ? round(($up[$c] ?? 0) / $known[$c] * 100, 1) : null;
        }

        return $out;
    }

    /**
     * @param  list<string>  $components
     * @return array<string, list<array{at: string, status: string, value: int|null}>>
     */
    public function sparklines(array $components, CarbonImmutable $from, CarbonImmutable $to): array
    {
        $span = max(1, $to->getTimestamp() - $from->getTimestamp());
        $slice = (int) ceil($span / self::SLICES);
        $db = ObservabilityDb::connection();
        $epoch = $db->getDriverName() === 'pgsql' ? 'extract(epoch from bucket_start)' : "cast(strftime('%s', bucket_start) as integer)";
        $rows = $db->table('health_samples')
            ->whereIn('component', $components)->where('bucket_start', '>=', $from)->where('bucket_start', '<', $to)
            ->selectRaw("component, status, cast(floor(({$epoch} - ?) / ?) as integer) as slice, count(*) as c, avg(p95_ms) as p95", [$from->getTimestamp(), $slice])
            ->groupByRaw('component, status, slice')->get();

        $cells = [];
        foreach ($rows as $r) {
            $i = max(0, min(self::SLICES - 1, (int) $r->slice));
            $cell = $cells[$r->component][$i] ?? ['status' => 'unknown', 'sum' => 0.0, 'n' => 0];
            $cell['status'] = ComponentCatalog::worst([$cell['status'], (string) $r->status]);
            if ($r->p95 !== null) {
                $cell['sum'] += (float) $r->p95 * (int) $r->c;
                $cell['n'] += (int) $r->c;
            }
            $cells[$r->component][$i] = $cell;
        }
        $out = [];
        foreach ($components as $c) {
            $points = [];
            for ($i = 0; $i < self::SLICES; $i++) {
                $cell = $cells[$c][$i] ?? null;
                $points[] = [
                    'at' => $from->addSeconds($i * $slice)->toIso8601ZuluString(),
                    'status' => $cell['status'] ?? 'unknown',
                    'value' => $cell !== null && $cell['n'] > 0 ? (int) round($cell['sum'] / $cell['n']) : null,
                ];
            }
            $out[$c] = $points;
        }

        return $out;
    }

    public function platformUptime(CarbonImmutable $from, CarbonImmutable $to): ?float
    {
        $rows = ObservabilityDb::connection()->table('health_samples')
            ->whereIn('component', ['api', 'storefront', 'postgres', 'redis'])->where('status', '<>', 'unknown')
            ->where('bucket_start', '>=', $from)->where('bucket_start', '<', $to)
            ->groupBy('bucket_start')
            ->selectRaw("bucket_start, count(*) as known, sum(case when status in ('operational','degraded') then 1 else 0 end) as up")
            ->get();
        if ($rows->isEmpty()) {
            return null;
        }
        $upBuckets = $rows->filter(fn ($r) => (int) $r->up === (int) $r->known)->count();

        return round($upBuckets / $rows->count() * 100, 1);
    }
}
