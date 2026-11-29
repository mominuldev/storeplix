<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Domain\Backups\BackupHealth;
use Carbon\CarbonImmutable;

/**
 * PHASE-9A §5.2: the 2–3 label/value rows of each card. `tone` warning/danger when a value crosses the component's
 * degraded/down threshold (config('observability.components'), provider thresholds).
 */
final class CardMetrics
{
    /**
     * @param  array{status: string, reason: string|null, metrics: array<string, mixed>, checked_at?: string}  $state
     * @return list<array{key: string, label: string, value: int|float|null, unit: string, tone: string}>
     */
    public static function for(string $key, array $state, ?int $missedMinutes, ?int $merchants): array
    {
        $m = $state['metrics'];
        $c = (array) config("observability.components.{$key}", []);
        $checkedAgo = isset($state['checked_at']) ? max(0, CarbonImmutable::now()->getTimestamp() - CarbonImmutable::parse($state['checked_at'])->getTimestamp()) : null;

        if (ComponentCatalog::isProvider($key)) {
            $p = (array) config('observability.providers');
            $p95 = self::int($m['p95_ms_1h'] ?? null);
            $rate = isset($m['error_rate_bp_1h']) && is_numeric($m['error_rate_bp_1h']) ? round((int) $m['error_rate_bp_1h'] / 100, 1) : null;
            $rows = [
                self::row('p95', 'p95 · 1 h', $p95, 'ms', self::tone($p95, ProviderStatus::slowMs($key), null)),
                self::row('error_rate', 'Error rate · 1 h', $rate, 'percent', self::tone($rate, (float) ($p['degraded_error_ratio'] ?? 0.1) * 100, (float) ($p['down_error_ratio'] ?? 0.5) * 100)),
            ];
            $rows[] = in_array($key, ['sms', 'email'], true)
                ? self::row('calls', 'Calls · 1 h', self::int($m['calls_1h'] ?? null), 'count', 'default')
                : self::row('merchants_connected', 'Merchants connected', $merchants, 'count', 'default');

            return $rows;
        }

        return match ($key) {
            'api' => [
                self::row('p95', 'p95 · 10 min', self::int($m['p95_ms'] ?? null), 'ms', self::tone(self::int($m['p95_ms'] ?? null), (float) ($c['degraded_p95_ms'] ?? 500), null)),
                self::row('error_rate', '5xx rate · 5 min', isset($m['error_rate_bp']) && is_numeric($m['error_rate_bp']) ? round((int) $m['error_rate_bp'] / 100, 2) : null, 'percent',
                    self::tone(isset($m['error_rate_bp']) && is_numeric($m['error_rate_bp']) ? (int) $m['error_rate_bp'] / 100 : null, (float) ($c['degraded_5xx_ratio'] ?? 0.01) * 100, (float) ($c['down_5xx_ratio'] ?? 0.25) * 100)),
                self::row('requests_per_min', 'Requests / min', self::int($m['requests_per_min'] ?? null), 'per_min', 'default'),
            ],
            'scheduler' => [
                self::row('last_heartbeat', 'Last heartbeat', self::int($m['heartbeat_age_seconds'] ?? null), 'seconds_ago',
                    self::tone(self::int($m['heartbeat_age_seconds'] ?? null), (float) ($c['degraded_seconds'] ?? 90), (float) ($c['down_seconds'] ?? 180))),
                self::row('missed_minutes_24h', 'Missed minutes · 24 h', $missedMinutes, 'count', ($missedMinutes ?? 0) > 0 ? 'warning' : 'default'),
            ],
            'postgres' => [
                self::row('query_ms', 'Query', self::int($m['query_ms'] ?? null), 'ms', self::tone(self::int($m['query_ms'] ?? null), (float) ($c['degraded_ms'] ?? 200), null)),
                self::row('connections', 'Connections', self::pct($m['connections_ratio'] ?? null), 'percent', self::tone(self::pct($m['connections_ratio'] ?? null), (float) ($c['degraded_connections_ratio'] ?? 0.8) * 100, null)),
            ],
            'redis' => [
                self::row('latency_ms', 'Latency', self::int($m['latency_ms'] ?? null), 'ms', self::tone(self::int($m['latency_ms'] ?? null), (float) ($c['degraded_ms'] ?? 50), null)),
                self::row('memory', 'Memory', self::pct($m['memory_ratio'] ?? null), 'percent', self::tone(self::pct($m['memory_ratio'] ?? null), (float) ($c['degraded_memory_ratio'] ?? 0.85) * 100, null)),
            ],
            // PHASE-9B §5 (Figma 2157:12177).
            'backups' => self::backups($state),
            default => [
                self::row('response_ms', 'Response', self::int($m['response_ms'] ?? null), 'ms', $state['status'] === 'down' ? 'danger' : self::tone(self::int($m['response_ms'] ?? null), (float) ($c['degraded_ms'] ?? 1500), null)),
                self::row('last_check', 'Last check', $checkedAgo, 'seconds_ago', 'default'),
            ],
        };
    }

    /**
     * Last base backup (warning > 26 h, danger when the component is down), WAL archive lag (warning > 10 min), last
     * restore drill (warning > 35 days or failed).
     *
     * @param  array{status: string, reason: string|null, metrics: array<string, mixed>}  $state
     * @return list<array{key: string, label: string, value: int|float|null, unit: string, tone: string}>
     */
    private static function backups(array $state): array
    {
        $m = $state['metrics'];
        $base = self::int($m['base_backup_age_seconds'] ?? null);
        $lag = self::int($m['wal_lag_seconds'] ?? null);
        $drill = self::int($m['last_drill_age_seconds'] ?? null);
        $baseMax = BackupHealth::maxAgeHours() * 3600;
        $baseTone = $base !== null && $base > $baseMax ? ($state['status'] === 'down' ? 'danger' : 'warning') : 'default';
        $drillTone = ($m['last_drill_result'] ?? null) === 'failed' || ($drill !== null && $drill > BackupHealth::drillOverdueDays() * 86400) ? 'warning' : 'default';

        return [
            self::row('base_backup_age', 'Last base backup', $base, 'seconds_ago', $baseTone),
            self::row('wal_lag', 'WAL archive lag', $lag, 'seconds_ago', self::tone($lag, (float) BackupHealth::walMaxLagMinutes() * 60, null)),
            self::row('last_drill', 'Last restore drill', $drill, 'seconds_ago', $drillTone),
        ];
    }

    /** PHASE-9B §5: `HealthComponent.backup` (BackupCardExtras) from the component state. @return array{recovery_window_days: float|null, last_drill_result: string|null} */
    public static function backupExtras(array $state): array
    {
        $m = $state['metrics'] ?? [];
        $result = $m['last_drill_result'] ?? null;

        return [
            'recovery_window_days' => is_numeric($m['recovery_window_days'] ?? null) ? round((float) $m['recovery_window_days'], 1) : null,
            'last_drill_result' => in_array($result, ['passed', 'failed'], true) ? $result : null,
        ];
    }

    private static function row(string $key, string $label, int|float|null $value, string $unit, string $tone): array
    {
        return ['key' => $key, 'label' => $label, 'value' => $value, 'unit' => $unit, 'tone' => $tone];
    }

    private static function tone(int|float|null $value, float $warning, ?float $danger): string
    {
        return match (true) {
            $value === null => 'default',
            $danger !== null && $value >= $danger => 'danger',
            $value > $warning => 'warning',
            default => 'default',
        };
    }

    private static function int(mixed $v): ?int
    {
        return is_numeric($v) ? (int) $v : null;
    }

    private static function pct(mixed $ratio): ?float
    {
        return is_numeric($ratio) ? round((float) $ratio * 100, 1) : null;
    }
}
