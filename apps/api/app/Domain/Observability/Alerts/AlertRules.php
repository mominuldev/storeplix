<?php

declare(strict_types=1);

namespace App\Domain\Observability\Alerts;

use App\Domain\Backups\BackupHealth;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Health\HealthState;
use App\Domain\Observability\Health\Windows;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\AuditChain\AuditSealer;
use App\Domain\Security\AuditChain\AuditVerifications;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Http;
use Throwable;

/**
 * PHASE-9A §6.1 (P9A-23): the seven rules computed from the API's own data, plus PHASE-9B §6.1's three backup rules
 * (component `backups`) and PHASE-9D P9D-23's two audit chain rules. Each returns `ok`, `firing` (with the
 * firing components and a measured-value sentence) or `no_data` (input unavailable — e.g. `db_cpu` without
 * OBSERVABILITY_PROMETHEUS_URL). Thresholds from config('observability.alerts').
 */
class AlertRules
{
    public const KEYS = [
        'api_5xx_rate', 'api_p95_latency', 'queue_wait', 'db_cpu', 'redis_memory', 'scheduler_heartbeat', 'provider_down',
        // Phase 9b (PHASE-9B §6.1): ALERT_RULE_KEYS order
        'backup_stale', 'wal_archive_stale', 'restore_drill_overdue',
        // Phase 9d-B (PHASE-9D P9D-23)
        'audit_chain_broken', 'audit_seal_stale',
    ];

    /** Phase 9d-B: SECURITY_ALERT_RULE_KEYS. */
    public const AUDIT_CHAIN_KEYS = ['audit_chain_broken', 'audit_seal_stale'];

    /** Phase 9b: BACKUP_ALERT_RULE_KEYS (component `backups`). */
    public const BACKUP_KEYS = ['backup_stale', 'wal_archive_stale', 'restore_drill_overdue'];

    /** @var array<string, mixed>|null BackupHealth::facts() memo for one compute() */
    private ?array $backupFacts = null;

    public function __construct(private readonly Windows $windows, private readonly HealthState $state) {}

    /** @return array<string, array{state: string, components: array<string, string>}> rule → state + firing component → value text */
    public function compute(?CarbonImmutable $now = null): array
    {
        $now ??= CarbonImmutable::now();
        $this->backupFacts = null;
        $out = [];
        foreach (self::KEYS as $key) {
            try {
                $out[$key] = $this->{lcfirst(str_replace('_', '', ucwords($key, '_')))}($now);
            } catch (Throwable) {
                $out[$key] = ['state' => 'no_data', 'components' => []];
            }
        }

        return $out;
    }

    public static function config(string $key): array
    {
        return (array) config("observability.alerts.{$key}", []);
    }

    /** @param array<string, string> $components */
    private static function result(array $components): array
    {
        return ['state' => $components === [] ? 'ok' : 'firing', 'components' => $components];
    }

    private function api5xxRate(CarbonImmutable $now): array
    {
        $c = self::config('api_5xx_rate');
        $w = Windows::sum($this->windows->httpMinutes((int) ($c['window_minutes'] ?? 5), $now));
        if ($w['n'] < (int) ($c['min_requests'] ?? 100)) {
            return self::result([]);
        }
        $pct = $w['e'] / $w['n'] * 100;
        $threshold = (float) ($c['threshold'] ?? 1);

        return self::result($pct > $threshold ? ['api' => 'API 5xx rate '.self::num($pct).' % over '.($c['window_minutes'] ?? 5).' min (threshold '.self::num($threshold).' %)'] : []);
    }

    private function apiP95Latency(CarbonImmutable $now): array
    {
        $c = self::config('api_p95_latency');
        $w = Windows::sum($this->windows->httpMinutes((int) ($c['window_minutes'] ?? 10), $now));
        if ($w['n'] < (int) ($c['min_requests'] ?? 100)) {
            return self::result([]);
        }
        $p95 = Windows::p95Http($w);
        $threshold = (int) ($c['threshold'] ?? 500);

        return self::result($p95 !== null && $p95 > $threshold
            ? ['api' => 'API p95 latency '.$p95.' ms over '.($c['window_minutes'] ?? 10).' min (threshold '.$threshold.' ms)'] : []);
    }

    private function queueWait(CarbonImmutable $now): array
    {
        $snapshot = $this->state->queues();
        if ($snapshot === null || ! is_array($snapshot['queues'] ?? null)) {
            return ['state' => 'no_data', 'components' => []];
        }
        $threshold = (int) (self::config('queue_wait')['threshold'] ?? 300);
        $firing = [];
        foreach (ComponentCatalog::QUEUES as $name) {
            $age = $snapshot['queues'][$name]['oldest_job_age_seconds'] ?? null;
            if (is_numeric($age) && (int) $age > $threshold) {
                $firing['queue:'.$name] = "Oldest job in {$name} waiting ".self::minutes((int) $age).' (threshold '.self::minutes($threshold).')';
            }
        }

        return self::result($firing);
    }

    private function dbCpu(CarbonImmutable $now): array
    {
        $url = rtrim((string) config('observability.probes.prometheus_url'), '/');
        if ($url === '') {
            return ['state' => 'no_data', 'components' => []];
        }
        $timeout = (int) config('observability.probes.timeout_seconds', 3);
        $response = Http::connectTimeout($timeout)->timeout($timeout)->withoutRedirecting()
            ->get($url.'/api/v1/query', ['query' => (string) config('observability.probes.db_cpu_query')]);
        $value = $response->successful() ? ($response->json('data.result.0.value.1')) : null;
        if (! is_numeric($value)) {
            return ['state' => 'no_data', 'components' => []];
        }
        $threshold = (float) (self::config('db_cpu')['threshold'] ?? 80);

        return self::result((float) $value > $threshold ? ['postgres' => 'Database CPU '.self::num((float) $value).' % over 10 min (threshold '.self::num($threshold).' %)'] : []);
    }

    private function redisMemory(CarbonImmutable $now): array
    {
        $ratio = $this->state->current()['redis']['metrics']['memory_ratio'] ?? null;
        if (! is_numeric($ratio)) {
            return ['state' => 'no_data', 'components' => []];
        }
        $pct = (float) $ratio * 100;
        $threshold = (float) (self::config('redis_memory')['threshold'] ?? 85);

        return self::result($pct > $threshold ? ['redis' => 'Redis memory '.self::num($pct).' % (threshold '.self::num($threshold).' %)'] : []);
    }

    private function schedulerHeartbeat(CarbonImmutable $now): array
    {
        $beat = $this->state->heartbeat();
        if ($beat === null) {
            return ['state' => 'no_data', 'components' => []];
        }
        $age = $now->getTimestamp() - $beat->getTimestamp();
        $threshold = (int) (self::config('scheduler_heartbeat')['threshold'] ?? 180);

        return self::result($age > $threshold ? ['scheduler' => 'No scheduler heartbeat for '.self::minutes($age).' (threshold '.self::minutes($threshold).')'] : []);
    }

    private function providerDown(CarbonImmutable $now): array
    {
        $current = $this->state->current();
        $firing = [];
        foreach (ComponentCatalog::providers() as $p) {
            if (($current[$p]['status'] ?? null) === 'down') {
                $firing[$p] = ComponentCatalog::name($p).' down: '.($current[$p]['reason'] ?? 'failing calls');
            }
        }

        return self::result($firing);
    }

    /**
     * PHASE-9B P9B-12 inputs: null (→ no_data) while backups are not monitored or nothing was ever reported.
     *
     * @return array<string, mixed>|null
     */
    private function backups(CarbonImmutable $now): ?array
    {
        if (! BackupHealth::monitored()) {
            return null;
        }
        $this->backupFacts ??= app(BackupHealth::class)->facts($now);

        return $this->backupFacts['configured'] ? $this->backupFacts : null;
    }

    private function backupStale(CarbonImmutable $now): array
    {
        $f = $this->backups($now);
        if ($f === null || $f['mode'] !== 'pgbackrest') {
            return ['state' => 'no_data', 'components' => []];
        }
        $hours = (int) (self::config('backup_stale')['threshold'] ?? 26);
        $base = $f['last_success_base'];
        if ($base === null) {
            return self::result(['backups' => 'No successful base backup (threshold '.$hours.' h)']);
        }
        $age = $now->getTimestamp() - $base->finished_at->getTimestamp();

        return self::result($age > $hours * 3600 ? ['backups' => 'Last successful base backup '.intdiv($age, 3600).' h ago (threshold '.$hours.' h)'] : []);
    }

    private function walArchiveStale(CarbonImmutable $now): array
    {
        $f = $this->backups($now);
        if ($f === null || $f['mode'] !== 'pgbackrest' || $f['wal']['state'] === 'unknown') {
            return ['state' => 'no_data', 'components' => []];
        }
        $wal = $f['wal'];
        $minutes = (int) (self::config('wal_archive_stale')['threshold'] ?? 10);
        $lag = $wal['lag_seconds'];

        return self::result(match (true) {
            $wal['state'] === 'failing' => ['backups' => 'WAL archiving failing'.($wal['failures_24h'] ? ' ('.$wal['failures_24h'].' failures in 24 h)' : '')],
            $wal['state'] === 'off' => ['backups' => 'WAL archiving off'],
            $lag !== null && $lag > $minutes * 60 => ['backups' => 'WAL last archived '.self::minutes($lag).' ago (threshold '.$minutes.' min)'],
            default => [],
        });
    }

    private function restoreDrillOverdue(CarbonImmutable $now): array
    {
        $f = $this->backups($now);
        if ($f === null) {
            return ['state' => 'no_data', 'components' => []];
        }
        $days = (int) (self::config('restore_drill_overdue')['threshold'] ?? 35);
        $passed = $f['last_passed_drill'];
        if ($passed === null) {
            return self::result(['backups' => 'No passed restore drill (threshold '.$days.' days)']);
        }

        return self::result(BackupHealth::drillOverdue($passed, $now, $days) ? ['backups' => 'Last passed restore drill '.BackupHealth::drillAgeDays($passed, $now).' days ago (threshold '.$days.' days)'] : []);
    }

    /** PHASE-9D P9D-23: the newest finished verification (passed / failed; error runs don't count) failed. */
    private function auditChainBroken(CarbonImmutable $now): array
    {
        if (! AuditSealer::enabled()) {
            return ['state' => 'no_data', 'components' => []];
        }
        $last = AuditVerifications::lastFinished();
        if ($last === null) {
            return ['state' => 'no_data', 'components' => []];
        }
        if ($last->status !== 'failed') {
            return self::result([]);
        }
        $breaks = (array) $last->breaks;
        $reason = is_array($breaks[0] ?? null) ? (string) ($breaks[0]['reason'] ?? '') : '';

        return self::result(['postgres' => 'Audit chain verification VER-'.$last->number.' failed: '.count($breaks).' break(s)'.($reason !== '' ? ' ('.$reason.')' : '')]);
    }

    /** PHASE-9D P9D-23: the oldest unsealed audit row (after the cutover) is older than the threshold. */
    private function auditSealStale(CarbonImmutable $now): array
    {
        if (! AuditSealer::enabled()) {
            return ['state' => 'no_data', 'components' => []];
        }
        $threshold = (int) (self::config('audit_seal_stale')['threshold'] ?? 900);
        $age = AuditChainStatus::facts()['oldest_seconds'];

        return self::result($age !== null && $age > $threshold
            ? ['scheduler' => 'Oldest unsealed audit row '.self::minutes($age).' old (threshold '.self::minutes($threshold).')'] : []);
    }

    private static function num(float $v): string
    {
        return rtrim(rtrim(number_format($v, 1, '.', ''), '0'), '.');
    }

    private static function minutes(int $seconds): string
    {
        return $seconds >= 60 ? self::num($seconds / 60).' min' : $seconds.' s';
    }
}
