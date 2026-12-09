<?php

declare(strict_types=1);

namespace App\Support\Observability\Metrics;

use App\Domain\Backups\BackupHealth;
use App\Domain\Observability\Alerts\AlertRules;
use App\Domain\Observability\Health\ComponentCatalog;
use App\Domain\Observability\Health\HealthState;
use App\Domain\Observability\ObservabilityDb;
use App\Domain\Security\AuditChain\AuditChainStatus;
use App\Domain\Security\AuditChain\AuditVerifications;
use App\Domain\Tenancy\Database\AuditPartitions;
use App\Domain\Tenancy\Support\ReplicaDb;
use App\Support\Observability\Keys;
use App\Support\Observability\Store\ObservabilityStore;
use Illuminate\Support\Facades\Cache;
use Throwable;

/**
 * PHASE-9A §4.3: Prometheus text exposition (0.0.4) of the `storeplix_*` families — counters and histograms from the
 * shared store, gauges from the latest health state (queue sizes and ages, heartbeat, component status, Redis memory,
 * alert rules) and `build_info`. Labels only from fixed sets (P9A-12, S353): never a tenant, store, user, host or IP.
 */
final class MetricsRenderer
{
    private const PREFIX = 'storeplix_';

    public function __construct(private readonly ObservabilityStore $store, private readonly HealthState $state) {}

    public function render(): string
    {
        $out = [];
        $this->counter($out, MetricsRegistry::HTTP_REQUESTS, 'API requests by route name, method and status class.');
        $this->histogram($out, MetricsRegistry::HTTP_DURATION, 'API request duration in seconds by route name.', Histogram::HTTP_BUCKETS);
        $this->counter($out, MetricsRegistry::FAILED_JOBS, 'Queue jobs that failed for good, by queue.');
        $this->counter($out, MetricsRegistry::PROVIDER_CALLS, 'Outbound provider calls by provider and outcome (ok, error, timeout).');
        $this->histogram($out, MetricsRegistry::PROVIDER_DURATION, 'Outbound provider call duration in seconds.', Histogram::PROVIDER_BUCKETS);
        $this->counter($out, MetricsRegistry::CSP_REPORTS, 'CSP violation reports counted, by app and disposition (PHASE-9D §2.5).');
        $this->counter($out, MetricsRegistry::CSP_REPORTS_DROPPED, 'CSP violation reports not counted, by reason.');
        $this->gauges($out);
        $this->family($out, 'build_info', 'gauge', 'Build information.', [
            [['version' => (string) config('storeplix.version'), 'release' => (string) config('observability.release', 'dev')], 1],
        ]);

        return implode("\n", $out)."\n";
    }

    /** @param list<string> $out */
    private function counter(array &$out, string $family, string $help): void
    {
        $samples = [];
        foreach ($this->read($family) as $labels => $value) {
            $samples[] = [self::parse($labels), (float) $value];
        }
        $this->family($out, $family, 'counter', $help, $samples);
    }

    /**
     * @param  list<string>  $out
     * @param  list<int|float>  $buckets
     */
    private function histogram(array &$out, string $family, string $help, array $buckets): void
    {
        $series = [];
        foreach ($this->read($family) as $field => $value) {
            [$labels, $part] = array_pad(explode('|', $field, 2), 2, '');
            $series[$labels][$part] = (float) $value;
        }
        $out[] = '# HELP '.self::PREFIX.$family.' '.$help;
        $out[] = '# TYPE '.self::PREFIX.$family.' histogram';
        ksort($series);
        foreach ($series as $labels => $parts) {
            $base = self::parse($labels);
            $cumulative = 0.0;
            foreach ($buckets as $le) {
                $cumulative += $parts['le='.Histogram::le($le)] ?? 0;
                $out[] = self::line($family.'_bucket', $base + ['le' => Histogram::le($le)], $cumulative);
            }
            $cumulative += $parts['le=+Inf'] ?? 0;
            $out[] = self::line($family.'_bucket', $base + ['le' => '+Inf'], $cumulative);
            $out[] = self::line($family.'_sum', $base, $parts['sum'] ?? 0);
            $out[] = self::line($family.'_count', $base, $parts['count'] ?? $cumulative);
        }
    }

    /** @param list<string> $out */
    private function gauges(array &$out): void
    {
        try {
            $current = $this->state->current();
            $queues = $this->state->queues();
            $beat = $this->state->heartbeat();
            $alerts = $this->state->alerts();
        } catch (Throwable) {
            $current = [];
            $queues = null;
            $beat = null;
            $alerts = [];
        }

        $size = [];
        $age = [];
        foreach (ComponentCatalog::QUEUES as $name) {
            $q = (array) ($queues['queues'][$name] ?? []);
            if (is_numeric($q['jobs'] ?? null)) {
                $size[] = [['queue' => $name], (float) $q['jobs']];
            }
            $age[] = [['queue' => $name], is_numeric($q['oldest_job_age_seconds'] ?? null) ? (float) $q['oldest_job_age_seconds'] : 0.0];
        }
        $this->family($out, 'queue_size', 'gauge', 'Ready jobs per queue (delayed jobs not counted).', $size);
        $this->family($out, 'queue_oldest_job_age_seconds', 'gauge', 'Age of the oldest ready job per queue (0 when empty).', $age);
        $this->family($out, 'scheduler_heartbeat_timestamp_seconds', 'gauge', 'Unix time of the last scheduler heartbeat.',
            $beat !== null ? [[[], (float) $beat->getTimestamp()]] : []);

        $status = [];
        foreach (ComponentCatalog::tracked() as $key) {
            $current_ = $current[$key]['status'] ?? 'unknown';
            foreach (ComponentCatalog::STATUSES as $s) {
                $status[] = [['component' => $key, 'kind' => ComponentCatalog::kind($key), 'status' => $s], $s === $current_ ? 1.0 : 0.0];
            }
        }
        $this->family($out, 'component_status', 'gauge', '1 for the current status of each monitored component.', $status);

        $ratio = $current['redis']['metrics']['memory_ratio'] ?? null;
        $this->family($out, 'redis_memory_used_ratio', 'gauge', 'Redis used memory / maxmemory (else total system memory).',
            is_numeric($ratio) ? [[[], (float) $ratio]] : []);

        $firing = [];
        foreach (AlertRules::KEYS as $rule) {
            foreach (array_keys((array) ($alerts[$rule]['components'] ?? [])) as $component) {
                $firing[] = [['rule' => $rule, 'component' => (string) $component], 1.0];
            }
        }
        $this->family($out, 'alert_rule_firing', 'gauge', 'In-app alert rules currently firing, by rule and component.', $firing);

        $this->backupGauges($out);
        $this->replicaMetrics($out);
        $this->auditPartitionGauges($out);
        $this->auditChainGauges($out);
    }

    /**
     * PHASE-9D §4.5 / P9D-23 (S405): `audit_chain_last_verify_ok` (0/1 from the newest finished — passed or failed —
     * verification; absent until one exists; an `error` run never sets 0), its timestamp, unsealed rows (capped) and the
     * oldest unsealed row's age (0 when none). Facts cached 60 s.
     *
     * @param  list<string>  $out
     */
    private function auditChainGauges(array &$out): void
    {
        try {
            $last = AuditVerifications::lastFinished();
            $facts = AuditChainStatus::facts();
        } catch (Throwable) {
            return;
        }
        $this->family($out, 'audit_chain_last_verify_ok', 'gauge', '1 when the newest finished audit chain verification passed, 0 when it failed.',
            $last !== null ? [[[], $last->status === 'passed' ? 1.0 : 0.0]] : []);
        $finished = $last?->getAttribute('finished_at');
        $this->family($out, 'audit_chain_last_verify_timestamp_seconds', 'gauge', 'Unix time the newest finished audit chain verification ended.',
            $finished instanceof \DateTimeInterface ? [[[], (float) $finished->getTimestamp()]] : []);
        $this->family($out, 'audit_unsealed_rows', 'gauge', 'Audit rows not yet sealed into a chain (counted up to '.(int) config('audit.chain.unsealed_cap', 10000).').', [[[], (float) $facts['unsealed']]]);
        $this->family($out, 'audit_oldest_unsealed_seconds', 'gauge', 'Age of the oldest unsealed audit row (0 when none).', [[[], (float) ($facts['oldest_seconds'] ?? 0)]]);
    }

    /**
     * PHASE-9C §2.3: only when a replica is configured. `up` 0/1, `lag_seconds` absent when unknown, and the fallback
     * counter by fixed reason. The verdict is cached (≤ 5 s healthy, 30 s after a failure) and a probe has a 2 s connect
     * timeout, so a dead replica never fails or hangs a scrape.
     *
     * @param  list<string>  $out
     */
    private function replicaMetrics(array &$out): void
    {
        try {
            $replica = app(ReplicaDb::class);
            $status = $replica->status();
        } catch (Throwable) {
            $status = ['up' => false, 'lag' => null];
            $replica = null;
        }
        if ($status === null) {
            return;
        }
        $this->family($out, 'db_replica_up', 'gauge', '1 when the read replica is reachable, a standby and within the lag limit.', [[[], $status['up'] ? 1.0 : 0.0]]);
        $this->family($out, 'db_replica_lag_seconds', 'gauge', 'Replica replay lag in seconds (absent when unknown).',
            $status['lag'] !== null ? [[[], round((float) $status['lag'], 3)]] : []);
        $this->counter($out, MetricsRegistry::REPLICA_FALLBACKS, 'Replica-eligible reads served by the primary, by reason.');
    }

    /**
     * PHASE-9C §3.2: audit_logs partition gauges (Postgres, after the partitioning migration; absent on sqlite). Read
     * through the owner's definer function on the platform connection; the default partition is counted up to a cap.
     * Cached 60 s.
     *
     * @param  list<string>  $out
     */
    private function auditPartitionGauges(array &$out): void
    {
        try {
            $status = Cache::remember('sp:audit-partitions:status', 60, fn () => AuditPartitions::status(ObservabilityDb::connection()) ?? false);
        } catch (Throwable) {
            $status = false;
        }
        if (! is_array($status)) {
            return;
        }
        $this->family($out, 'audit_partition_months_ahead', 'gauge', 'Whole months after the current one with an audit_logs partition.', [[[], (float) $status['months_ahead']]]);
        $this->family($out, 'audit_default_partition_rows', 'gauge', 'Rows in audit_logs_default (counted up to '.AuditPartitions::DEFAULT_ROWS_CAP.').', [[[], (float) $status['default_rows']]]);
    }

    /**
     * PHASE-9B §6.2 (S377): backup gauges — `kind` ∈ full, differential, archive_check, restore_drill; no tenant, host or
     * bucket label; a family is empty when its value is unknown.
     *
     * @param  list<string>  $out
     */
    private function backupGauges(array &$out): void
    {
        try {
            $g = app(BackupHealth::class)->gauges();
        } catch (Throwable) {
            $g = ['backups_monitored' => [[[], BackupHealth::monitored() ? 1.0 : 0.0]]];
        }
        $help = [
            'backups_monitored' => '1 when backups are monitored (BACKUPS_MONITORED).',
            'backup_last_success_timestamp_seconds' => 'Unix time of the newest successful backup run by kind (restore_drill = last passed drill).',
            'backup_last_run_failed' => '1 when the newest run of a kind failed.',
            'backup_last_report_timestamp_seconds' => 'Unix time of the newest report from the backup host.',
            'wal_last_archived_timestamp_seconds' => 'Unix time of the last archived WAL segment.',
            'wal_archive_failing' => '1 when WAL archiving is failing or off.',
            'backup_repo_size_bytes' => 'Backup repository size in bytes (newest status snapshot).',
            'restore_drill_duration_seconds' => 'Total duration of the last passed restore drill.',
        ];
        foreach ($help as $family => $text) {
            $this->family($out, $family, 'gauge', $text, $g[$family] ?? []);
        }
    }

    /**
     * @param  list<string>  $out
     * @param  list<array{0: array<string, string>, 1: float|int}>  $samples
     */
    private function family(array &$out, string $family, string $type, string $help, array $samples): void
    {
        $out[] = '# HELP '.self::PREFIX.$family.' '.$help;
        $out[] = '# TYPE '.self::PREFIX.$family.' '.$type;
        usort($samples, fn (array $a, array $b) => strcmp(json_encode($a[0]) ?: '', json_encode($b[0]) ?: ''));
        foreach ($samples as [$labels, $value]) {
            $out[] = self::line($family, $labels, $value);
        }
    }

    /** @return array<string, string> */
    private function read(string $family): array
    {
        try {
            return $this->store->hash(Keys::metric($family));
        } catch (Throwable) {
            return [];
        }
    }

    /** @return array<string, string> */
    private static function parse(string $labels): array
    {
        $out = [];
        foreach ($labels === '' ? [] : explode(',', $labels) as $pair) {
            [$k, $v] = array_pad(explode('=', $pair, 2), 2, '');
            if (preg_match('/^[a-z_]+$/', $k) === 1) {
                $out[$k] = $v;
            }
        }

        return $out;
    }

    /** @param array<string, string> $labels */
    private static function line(string $family, array $labels, float|int $value): string
    {
        $pairs = [];
        foreach ($labels as $k => $v) {
            $pairs[] = $k.'="'.str_replace(['\\', '"', "\n"], ['\\\\', '\\"', '\\n'], (string) $v).'"';
        }
        $number = is_float($value) && floor($value) === $value && abs($value) < 1e15 ? (string) (int) $value : (string) $value;

        return self::PREFIX.$family.($pairs === [] ? '' : '{'.implode(',', $pairs).'}').' '.$number;
    }
}
