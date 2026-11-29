<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Observability\Incidents\IncidentPresenter;
use App\Domain\Observability\Incidents\Models\Incident;
use App\Domain\Observability\ObservabilityDb;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Cache;
use Throwable;

/**
 * PHASE-9A §5.3 – §5.5 (P9A-21): the summary (sidebar line, banner, nav badge, dashboard card) and the overview
 * (groups, queues, alert rules, recent incidents, stats, links). Live state from the shared store; when the store is
 * unreachable the latest samples from Postgres with `stale: true` and Redis down. Fixed strings only (P9A-33).
 */
final class HealthReporter
{
    public const RANGES = ['24h' => 86400, '7d' => 604800, '30d' => 2592000];

    public function __construct(
        private readonly HealthState $state,
        private readonly SampleStats $stats,
        private readonly MerchantsConnected $merchants,
    ) {}

    /** @return array{states: array<string, array{status: string, reason: string|null, metrics: array<string, mixed>, checked_at?: string}>, checked_at: CarbonImmutable|null, stale: bool, fallback: bool} */
    public function live(): array
    {
        try {
            $states = $this->state->current();
            $checkedAt = $this->state->checkedAt();
            $fallback = false;
        } catch (Throwable) {
            [$states, $checkedAt] = $this->fromSamples();
            $states['redis'] = ['status' => 'down', 'reason' => 'Connection failed', 'metrics' => []];
            $fallback = true;
        }
        $stale = $fallback || $checkedAt === null
            || CarbonImmutable::now()->getTimestamp() - $checkedAt->getTimestamp() > (int) config('observability.stale_after_seconds', 180);

        return ['states' => $states, 'checked_at' => $checkedAt, 'stale' => $stale, 'fallback' => $fallback];
    }

    /** @return array<string, string> component → status (cards + queues) */
    public function statuses(?array $live = null): array
    {
        $live ??= $this->live();
        $out = [];
        foreach (ComponentCatalog::tracked() as $key) {
            $out[$key] = $live['states'][$key]['status'] ?? 'unknown';
        }

        return $out;
    }

    /** @return array<string, mixed> HealthSummary */
    public function summary(?array $live = null): array
    {
        $live ??= $this->live();
        $states = $live['states'];
        $cards = ComponentCatalog::components();
        $counts = ['operational' => 0, 'degraded' => 0, 'down' => 0, 'unknown' => 0];
        foreach ($cards as $key) {
            $counts[$states[$key]['status'] ?? 'unknown']++;
        }
        $tracked = ComponentCatalog::tracked();
        $all = array_map(fn (string $k) => $states[$k]['status'] ?? 'unknown', $tracked);
        $overall = $live['stale'] ? 'unknown' : ComponentCatalog::worst($all);

        $bad = array_values(array_filter($tracked, fn (string $k) => in_array($states[$k]['status'] ?? 'unknown', ['down', 'degraded'], true)));
        usort($bad, fn (string $a, string $b) => (ComponentCatalog::RANK[$states[$b]['status']] <=> ComponentCatalog::RANK[$states[$a]['status']])
            ?: (array_search($a, $tracked, true) <=> array_search($b, $tracked, true)));
        $worst = array_map(fn (string $k) => ['key' => $k, 'name' => ComponentCatalog::name($k), 'status' => $states[$k]['status'],
            'reason' => $states[$k]['reason'] ?? null], array_slice($bad, 0, 3));

        $open = ObservabilityDb::query(Incident::class)->where('status', '<>', Incident::RESOLVED)
            ->orderByDesc('started_at')->orderByDesc('id')->get(['id', 'components']);
        $worstKeys = array_column($worst, 'key');
        $linked = $open->first(fn (Incident $i) => array_intersect($i->components, $worstKeys) !== []);

        $now = CarbonImmutable::now();
        $uptime = $this->stats->uptime($cards, $now->subDay(), $now);
        $order = array_flip($cards);
        $rows = $cards;
        usort($rows, function (string $a, string $b) use ($states, $order) {
            $ra = in_array($states[$a]['status'] ?? 'unknown', ['down', 'degraded'], true) ? ComponentCatalog::RANK[$states[$a]['status']] : 0;
            $rb = in_array($states[$b]['status'] ?? 'unknown', ['down', 'degraded'], true) ? ComponentCatalog::RANK[$states[$b]['status']] : 0;

            return ($rb <=> $ra) ?: ($order[$a] <=> $order[$b]);
        });
        $highlights = array_map(fn (string $k) => [
            'key' => $k,
            'name' => ComponentCatalog::name($k),
            'group' => ComponentCatalog::group($k),
            'status' => $states[$k]['status'] ?? 'unknown',
            'uptime_percent_24h' => $uptime[$k] ?? null,
            'reason' => $states[$k]['reason'] ?? null,
        ], array_slice($rows, 0, 6));

        return [
            'overall_status' => $overall,
            'counts' => $counts,
            'worst' => $worst,
            'open_incidents_count' => $open->count(),
            'linked_incident_id' => $linked?->id,
            'checked_at' => $live['checked_at']?->toIso8601ZuluString(),
            'stale' => $live['stale'],
            'highlights' => $highlights,
        ];
    }

    /** @return array<string, mixed> HealthOverview (cached 15 s per range) */
    public function overview(string $range): array
    {
        return Cache::remember('obs:overview:'.$range, 15, fn () => $this->buildOverview($range));
    }

    /** @return array<string, mixed> */
    public function buildOverview(string $range): array
    {
        $now = CarbonImmutable::now();
        $from = $now->subSeconds(self::RANGES[$range] ?? 86400);
        $live = $this->live();
        $states = $live['states'];
        $cards = ComponentCatalog::components();
        $uptime = $this->stats->uptime($cards, $from, $now);
        $sparks = $this->stats->sparklines($cards, $from, $now);
        $statuses = $this->statuses($live);
        $merchants = $this->merchants->counts();
        $missed = $this->missedHeartbeatMinutes($now);

        $openIncidents = ObservabilityDb::query(Incident::class)->where('status', '<>', Incident::RESOLVED)
            ->orderByDesc('started_at')->orderByDesc('id')->get(['id', 'components']);
        $openFor = fn (string $k) => $openIncidents->first(fn (Incident $i) => in_array($k, $i->components, true))?->id;

        $groups = [];
        foreach (ComponentCatalog::GROUPS as $group => $name) {
            $components = [];
            foreach ($cards as $key) {
                if (ComponentCatalog::group($key) !== $group) {
                    continue;
                }
                $s = $states[$key] ?? ['status' => 'unknown', 'reason' => 'No checks yet', 'metrics' => []];
                $card = [
                    'key' => $key,
                    'name' => ComponentCatalog::name($key),
                    'group' => $group,
                    'kind' => ComponentCatalog::kind($key),
                    'subtitle' => ComponentCatalog::subtitle($key),
                    'status' => $s['status'],
                    'status_reason' => $s['status'] === 'operational' ? null : ($s['reason'] ?? null),
                    'uptime_percent' => $uptime[$key] ?? null,
                    'sparkline' => $sparks[$key] ?? [],
                    'metrics' => CardMetrics::for($key, $s, $key === 'scheduler' ? $missed : null, $merchants[$key] ?? null),
                    'last_checked_at' => $s['checked_at'] ?? null,
                    'open_incident_id' => $openFor($key),
                    'merchants_connected' => ComponentCatalog::isProvider($key) ? ($merchants[$key] ?? null) : null,
                ];
                if ($key === 'backups') {
                    $card['backup'] = CardMetrics::backupExtras($s); // PHASE-9B §5: PITR window in place of uptime
                }
                $components[] = $card;
            }
            $groups[] = ['key' => $group, 'name' => $name, 'components' => $components];
        }

        $since7 = $now->subDays(7);
        $recent = ObservabilityDb::query(Incident::class)->where('started_at', '>=', $since7)
            ->orderByDesc('started_at')->orderByDesc('id')->limit(10)->get();
        $resolved7 = ObservabilityDb::query(Incident::class)->where('status', Incident::RESOLVED)->where('resolved_at', '>=', $since7)->get(['started_at', 'resolved_at']);

        return [
            'range' => $range,
            'summary' => $this->summary($live),
            'groups' => $groups,
            'queues' => $this->queues($statuses),
            'alert_rules' => $this->alertRules(),
            'recent_incidents' => (new IncidentPresenter($statuses))->summaries($recent),
            'incident_stats' => [
                'incidents_7d' => ObservabilityDb::query(Incident::class)->where('started_at', '>=', $since7)->count(),
                'mean_time_to_resolve_seconds_7d' => self::mttr($resolved7->all()),
                'platform_uptime_percent_30d' => $this->stats->platformUptime($now->subDays(30), $now),
            ],
            'links' => [
                'sentry_url' => config('observability.links.sentry_url') ?: null,
                'grafana_url' => config('observability.links.grafana_url') ?: null,
            ],
        ];
    }

    /** @param list<Incident> $resolved */
    public static function mttr(array $resolved): ?int
    {
        if ($resolved === []) {
            return null;
        }
        $total = 0;
        foreach ($resolved as $i) {
            $total += max(0, $i->resolved_at->getTimestamp() - $i->started_at->getTimestamp());
        }

        return (int) round($total / count($resolved));
    }

    /** @param array<string, string> $statuses @return array<string, mixed> QueueHealthBlock */
    public function queues(array $statuses = []): array
    {
        try {
            $snapshot = $this->state->queues();
        } catch (Throwable) {
            $snapshot = null;
        }
        $rows = [];
        $over = 0;
        $failed = 0;
        foreach (ComponentCatalog::QUEUES as $name) {
            $q = (array) ($snapshot['queues'][$name] ?? []);
            $age = isset($q['oldest_job_age_seconds']) && is_numeric($q['oldest_job_age_seconds']) ? (int) $q['oldest_job_age_seconds'] : null;
            $state = QueueSnapshot::state($age);
            $over += $state === 'over_threshold' ? 1 : 0;
            $failed += (int) ($q['failed_jobs_24h'] ?? 0);
            $rows[] = [
                'name' => $name,
                'description' => (string) config("observability.queues.names.{$name}", ''),
                'jobs' => (int) ($q['jobs'] ?? 0),
                'oldest_job_age_seconds' => $age,
                'state' => $state,
                'failed_jobs_24h' => (int) ($q['failed_jobs_24h'] ?? 0),
            ];
        }

        return [
            'threshold_seconds' => (int) config('observability.queues.threshold_seconds', 300),
            'warn_seconds' => (int) config('observability.queues.warn_seconds', 180),
            'over_threshold_count' => $over,
            'failed_jobs_24h' => $failed,
            'checked_at' => is_string($snapshot['checked_at'] ?? null) ? $snapshot['checked_at'] : null,
            'queues' => $rows,
        ];
    }

    /** @return list<array<string, mixed>> AlertRule[] (read-only) */
    public function alertRules(): array
    {
        try {
            $alerts = $this->state->alerts();
        } catch (Throwable) {
            $alerts = [];
        }
        $out = [];
        foreach (AlertRules::KEYS as $key) {
            $c = AlertRules::config($key);
            $a = $alerts[$key] ?? null;
            $out[] = [
                'key' => $key,
                'name' => (string) ($c['name'] ?? $key),
                'condition' => (string) ($c['condition'] ?? ''),
                'state' => is_array($a) ? (string) ($a['state'] ?? 'no_data') : 'no_data',
                'firing_components' => is_array($a) ? array_map(fn (string $k) => ['key' => $k, 'name' => ComponentCatalog::name($k)],
                    array_keys((array) ($a['components'] ?? []))) : [],
                'since' => is_array($a) ? ($a['since'] ?? null) : null,
            ];
        }

        return $out;
    }

    /** Scheduler card: minutes in 24 h whose scheduler state was not operational (from samples). */
    private function missedHeartbeatMinutes(CarbonImmutable $now): ?int
    {
        $rows = ObservabilityDb::connection()->table('health_samples')->where('component', 'scheduler')
            ->where('bucket_start', '>=', $now->subDay())->get(['observations', 'up_observations', 'status', 'metrics']);
        if ($rows->isEmpty()) {
            return null;
        }
        $missed = 0;
        foreach ($rows as $r) {
            $m = is_string($r->metrics) ? json_decode($r->metrics, true) : null;
            $missed += (int) (is_array($m) && isset($m['missed_minutes']) ? $m['missed_minutes'] : 0);
        }

        return $missed;
    }

    /** @return array{0: array<string, array{status: string, reason: string|null, metrics: array<string, mixed>}>, 1: CarbonImmutable|null} */
    private function fromSamples(): array
    {
        $latest = ObservabilityDb::connection()->table('health_samples')->max('bucket_start');
        if ($latest === null) {
            return [[], null];
        }
        $rows = ObservabilityDb::connection()->table('health_samples')->where('bucket_start', $latest)->get(['component', 'status']);
        $states = [];
        foreach ($rows as $r) {
            $states[(string) $r->component] = ['status' => (string) $r->status, 'reason' => null, 'metrics' => []];
        }

        return [$states, CarbonImmutable::parse((string) $latest, 'UTC')];
    }
}
