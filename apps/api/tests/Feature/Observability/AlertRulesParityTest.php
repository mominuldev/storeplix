<?php

declare(strict_types=1);

namespace Tests\Feature\Observability;

use App\Domain\Observability\Alerts\AlertRules;
use PHPUnit\Framework\Attributes\Group;
use Tests\TestCase;

/**
 * PHASE-9A P9A-15, §6.3, §14.1 rules parity: the thresholds, windows and severities in config/observability.php equal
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
}
