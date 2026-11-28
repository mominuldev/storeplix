<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents;

use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Health\HealthReporter;
use App\Domain\Observability\Health\ProviderStatus;
use App\Domain\Observability\Health\SampleStats;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use Carbon\CarbonImmutable;
use Illuminate\Contracts\Pagination\CursorPaginator;
use Illuminate\Database\Eloquent\Builder;

/** PHASE-9A §7.2 list (cursor, counts, stats) and §7.8 incident metrics (from `health_samples`). */
final class IncidentQueries
{
    public function __construct(private readonly SampleStats $stats) {}

    /**
     * @param  array{status?: string, severity?: string}  $filter
     * @return CursorPaginator<int, Incident>
     */
    public function page(array $filter, int $perPage, ?string $cursor): CursorPaginator
    {
        return $this->filtered($filter)->orderByDesc('started_at')->orderByDesc('id')
            ->cursorPaginate($perPage, ['*'], 'cursor', $cursor);
    }

    /**
     * @param  array{status?: string, severity?: string}  $filter
     * @return array<string, mixed> counts, severity_counts, stats
     */
    public function meta(array $filter): array
    {
        $bySeverity = isset($filter['severity']) ? ['severity' => $filter['severity']] : [];
        $byStatus = isset($filter['status']) ? ['status' => $filter['status']] : [];
        $now = CarbonImmutable::now();
        $since30 = $now->subDays(30);
        $last30 = ObservabilityDb::query(Incident::class)->where('started_at', '>=', $since30)
            ->groupBy('severity')->selectRaw('severity, count(*) as c')->pluck('c', 'severity');
        $resolved30 = ObservabilityDb::query(Incident::class)->where('status', Incident::RESOLVED)->where('resolved_at', '>=', $since30)->get(['started_at', 'resolved_at']);
        $severityCounts = $this->filtered($byStatus)->groupBy('severity')->selectRaw('severity, count(*) as c')->pluck('c', 'severity');

        return [
            'counts' => [
                'all' => $this->filtered($bySeverity)->count(),
                'ongoing' => $this->filtered($bySeverity + ['status' => 'ongoing'])->count(),
                'resolved' => $this->filtered($bySeverity + ['status' => 'resolved'])->count(),
            ],
            'severity_counts' => array_combine(Incident::SEVERITIES, array_map(fn ($s) => (int) ($severityCounts[$s] ?? 0), Incident::SEVERITIES)),
            'stats' => [
                'ongoing' => ObservabilityDb::query(Incident::class)->where('status', '<>', Incident::RESOLVED)->count(),
                'incidents_30d' => (int) $last30->sum(),
                'incidents_30d_by_severity' => array_combine(Incident::SEVERITIES, array_map(fn ($s) => (int) ($last30[$s] ?? 0), Incident::SEVERITIES)),
                'mean_time_to_resolve_seconds_30d' => HealthReporter::mttr($resolved30->all()),
                'uptime_percent_30d' => $this->stats->platformUptime($since30, $now),
            ],
        ];
    }

    /** @return array<string, mixed> IncidentMetrics */
    public function metrics(Incident $incident): array
    {
        $now = CarbonImmutable::now();
        $to = $incident->resolved_at !== null ? CarbonImmutable::instance($incident->resolved_at)->addMinutes(30)->min($now) : $now;
        $to = CarbonImmutable::createFromTimestampUTC($to->getTimestamp() - ($to->getTimestamp() % 300));
        $from = $to->subHours(6);
        $component = null;
        foreach ($incident->components as $key) {
            if ($key === 'api' || ComponentCatalog::isProvider($key)) {
                $component = $key;
                break;
            }
        }
        $base = [
            'component' => $component !== null ? ['key' => $component, 'name' => ComponentCatalog::name($component)] : null,
            'from' => $from->toIso8601ZuluString(),
            'to' => $to->toIso8601ZuluString(),
            'started_at' => $incident->started_at->toIso8601ZuluString(),
            'points' => [],
            'current_p95_ms' => null,
            'normal_p95_ms' => null,
            'current_error_rate_percent' => null,
            'p95_threshold_ms' => null,
            'error_rate_threshold_percent' => null,
        ];
        if ($component === null) {
            return $base;
        }
        $rows = ObservabilityDb::connection()->table('health_samples')->where('component', $component)
            ->where('bucket_start', '>=', $from)->where('bucket_start', '<', $to)->get(['bucket_start', 'calls', 'errors', 'p95_ms'])
            ->keyBy(fn ($r) => CarbonImmutable::parse((string) $r->bucket_start, 'UTC')->getTimestamp());
        $points = [];
        for ($b = $from; $b < $to; $b = $b->addMinutes(5)) {
            $r = $rows->get($b->getTimestamp());
            $points[] = [
                'at' => $b->toIso8601ZuluString(),
                'error_rate_percent' => $r !== null && (int) $r->calls > 0 ? round((int) $r->errors / (int) $r->calls * 100, 2) : null,
                'p95_ms' => $r !== null && $r->p95_ms !== null ? (int) $r->p95_ms : null,
            ];
        }
        $lastP95 = null;
        $lastRate = null;
        foreach (array_reverse($points) as $p) {
            $lastP95 ??= $p['p95_ms'];
            $lastRate ??= $p['error_rate_percent'];
        }
        $normal = ObservabilityDb::connection()->table('health_samples')->where('component', $component)->whereNotNull('p95_ms')
            ->where('bucket_start', '>=', CarbonImmutable::instance($incident->started_at)->subDays(7))->where('bucket_start', '<', $incident->started_at)
            ->orderBy('p95_ms')->pluck('p95_ms')->map(fn ($v) => (int) $v)->all();
        $c = (array) config('observability.components.api');

        return array_merge($base, [
            'points' => $points,
            'current_p95_ms' => $lastP95,
            'normal_p95_ms' => $normal === [] ? null : $normal[intdiv(count($normal), 2)],
            'current_error_rate_percent' => $lastRate,
            'p95_threshold_ms' => $component === 'api' ? (int) ($c['degraded_p95_ms'] ?? 500) : ProviderStatus::slowMs($component),
            'error_rate_threshold_percent' => $component === 'api' ? (float) ($c['degraded_5xx_ratio'] ?? 0.01) * 100
                : (float) config('observability.providers.degraded_error_ratio', 0.1) * 100,
        ]);
    }

    /**
     * @param  array{status?: string, severity?: string}  $filter
     * @return Builder<Incident>
     */
    private function filtered(array $filter): Builder
    {
        return ObservabilityDb::query(Incident::class)
            ->when(($filter['status'] ?? null) === 'ongoing', fn (Builder $q) => $q->where('status', '<>', Incident::RESOLVED))
            ->when(($filter['status'] ?? null) === 'resolved', fn (Builder $q) => $q->where('status', Incident::RESOLVED))
            ->when(isset($filter['severity']), fn (Builder $q) => $q->where('severity', $filter['severity']));
    }
}
