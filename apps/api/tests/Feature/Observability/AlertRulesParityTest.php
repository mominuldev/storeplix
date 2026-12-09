<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Observability\Alerts\AlertRules;
use PHPUnit\Framework\Attributes\Group;
use Tests\TestCase;

/**
 * PHASE-9A P9A-15, §6.3, §14.1 rules parity (+ PHASE-9B §6.3 backup group): the thresholds, windows and severities in config/observability.php equal
 * the numbers in infrastructure/observability/prometheus/rules/storeplix.rules.yml (one alert per in-app rule,
 * labelled `rule: <key>`). Reads the YAML as text (no YAML dependency in the API).
 */
#[Group('observability')]
class AlertRulesParityTest extends TestCase
{
    private const FILE = '/../../infrastructure/observability/prometheus/rules/storeplix.rules.yml';

    /** @return array<string, array{expr: string, severity: string}> rule key → alert */
    private function alerts(): array
    {
        $path = base_path().self::FILE;
        if (! is_file($path)) {
            $this->markTestSkipped('The Prometheus rule file (INFRA) is not in this checkout.');
        }
        $out = [];
        foreach (preg_split('/^\s*- alert:/m', (string) file_get_contents($path)) ?: [] as $block) {
            if (preg_match('/^\s*rule:\s*([a-z0-9_]+)\s*$/m', $block, $rule) !== 1) {
                continue;
            }
            preg_match('/^\s*severity:\s*(sev[123])\s*$/m', $block, $severity);
            preg_match('/expr:\s*\|?\s*\n?(.*?)\n\s*(?:for:|labels:)/s', $block, $expr);
            $out[$rule[1]] = ['expr' => (string) ($expr[1] ?? ''), 'severity' => (string) ($severity[1] ?? '')];
        }

        return $out;
    }

    private static function num(float|int $v): string
    {
        return rtrim(rtrim(number_format((float) $v, 4, '.', ''), '0'), '.');
    }

    public function test_every_in_app_rule_has_a_prometheus_twin_with_the_same_severity(): void
    {
        $alerts = $this->alerts();
        $this->assertSame(AlertRules::KEYS, array_values(array_intersect(AlertRules::KEYS, array_keys($alerts))));
        foreach (AlertRules::KEYS as $key) {
            $this->assertSame((string) AlertRules::config($key)['severity'], $alerts[$key]['severity'], $key);
        }
    }

    public function test_thresholds_match(): void
    {
        $a = $this->alerts();
        $c = fn (string $k) => AlertRules::config($k);

        $e = $a['api_5xx_rate']['expr'];
        $this->assertStringContainsString('> '.self::num($c('api_5xx_rate')['threshold'] / 100), $e);
        $this->assertStringContainsString('>= '.$c('api_5xx_rate')['min_requests'], $e);
        $this->assertStringContainsString('['.$c('api_5xx_rate')['window_minutes'].'m]', $e);

        $e = $a['api_p95_latency']['expr'];
        $this->assertStringContainsString('histogram_quantile(0.95', $e);
        $this->assertStringContainsString('> '.self::num($c('api_p95_latency')['threshold'] / 1000), $e);
        $this->assertStringContainsString('['.$c('api_p95_latency')['window_minutes'].'m]', $e);
        $this->assertStringContainsString('>= '.$c('api_p95_latency')['min_requests'], $e);

        $this->assertStringContainsString('> '.$c('queue_wait')['threshold'], $a['queue_wait']['expr']);
        $this->assertStringContainsString('> '.self::num($c('db_cpu')['threshold']), $a['db_cpu']['expr']);
        $this->assertStringContainsString('['.$c('db_cpu')['window_minutes'].'m]', $a['db_cpu']['expr']);
        $this->assertStringContainsString('> '.self::num($c('redis_memory')['threshold'] / 100), $a['redis_memory']['expr']);
        $this->assertStringContainsString('> '.$c('scheduler_heartbeat')['threshold'], $a['scheduler_heartbeat']['expr']);
        $this->assertStringContainsString('status="down"', $a['provider_down']['expr']);

        // the provider-down mirror reads the gauge this API renders
        $this->assertStringContainsString('storeplix_component_status{kind="provider"', $a['provider_down']['expr']);
        $this->assertStringContainsString('storeplix_scheduler_heartbeat_timestamp_seconds', $a['scheduler_heartbeat']['expr']);
    }

    /** PHASE-9B §6.3: the backup group — hours / minutes / days → seconds (written either as `26*3600` or `93600`). */
    public function test_backup_thresholds_match(): void
    {
        $a = $this->alerts();
        $c = fn (string $k) => (int) AlertRules::config($k)['threshold'];
        $seconds = function (string $expr, int $n, int $unit, string $key): void {
            $compact = (string) preg_replace('/\s+/', '', $expr);
            $this->assertTrue(str_contains($compact, '>'.$n.'*'.$unit) || str_contains($compact, '>'.($n * $unit)),
                "{$key}: expected > {$n}*{$unit} (or ".($n * $unit).') in: '.$expr);
        };
        foreach (AlertRules::BACKUP_KEYS as $key) {
            $this->assertArrayHasKey($key, $a, "Prometheus twin for {$key}");
            $this->assertStringContainsString('storeplix_backups_monitored', $a[$key]['expr'], $key.' is gated on monitoring');
        }
        $seconds($a['backup_stale']['expr'], $c('backup_stale'), 3600, 'backup_stale');
        $this->assertStringContainsString('storeplix_backup_last_success_timestamp_seconds', $a['backup_stale']['expr']);
        $seconds($a['wal_archive_stale']['expr'], $c('wal_archive_stale'), 60, 'wal_archive_stale');
        $this->assertStringContainsString('storeplix_wal_last_archived_timestamp_seconds', $a['wal_archive_stale']['expr']);
        $this->assertStringContainsString('storeplix_wal_archive_failing', $a['wal_archive_stale']['expr']);
        $seconds($a['restore_drill_overdue']['expr'], $c('restore_drill_overdue'), 86400, 'restore_drill_overdue');
        $this->assertStringContainsString('kind="restore_drill"', $a['restore_drill_overdue']['expr']);
    }

    /** PHASE-9D P9D-23: the audit chain pair reads the gauges this API renders, with the same threshold. */
    public function test_audit_chain_rules_match(): void
    {
        $a = $this->alerts();
        foreach (AlertRules::AUDIT_CHAIN_KEYS as $key) {
            $this->assertArrayHasKey($key, $a, "Prometheus twin for {$key}");
        }
        $this->assertStringContainsString('storeplix_audit_chain_last_verify_ok', $a['audit_chain_broken']['expr']);
        $this->assertStringContainsString('== 0', $a['audit_chain_broken']['expr']);
        $this->assertSame('sev1', $a['audit_chain_broken']['severity']);
        $this->assertStringContainsString('storeplix_audit_oldest_unsealed_seconds', $a['audit_seal_stale']['expr']);
        $this->assertStringContainsString('> '.(int) AlertRules::config('audit_seal_stale')['threshold'], $a['audit_seal_stale']['expr']);
        $this->assertSame((int) config('audit.chain.seal_stale_seconds'), (int) AlertRules::config('audit_seal_stale')['threshold']);
    }
}
