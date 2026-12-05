<?php

declare(strict_types=1);

namespace App\Domain\Security\Dependencies;

use Carbon\CarbonImmutable;
use Throwable;

/**
 * PHASE-9D §3 (S406): validates `dependency-audit.json` (`DependencyAuditReport`, schema `storeplix.dependency-audit.v1`,
 * written by .github/security/dependency-audit.py) and returns only the fields the API keeps. Unknown fields are ignored;
 * anything malformed rejects the whole report (`invalid_schema`). Strings are bounded (title cut to 200 chars).
 */
final class DependencyAuditReport
{
    public const SCHEMA = 'storeplix.dependency-audit.v1';

    public const ECOSYSTEMS = ['composer', 'pnpm'];

    public const SEVERITIES = ['critical', 'high', 'moderate', 'low'];

    /**
     * @return array{run_id: string, commit_sha: string, started_at: CarbonImmutable, finished_at: CarbonImmutable,
     *   ecosystems: list<array{key: string, packages: int, result: string, duration_seconds: int|null, advisories: list<array<string, mixed>>}>,
     *   exceptions: list<array{advisory_id: string, package: string, reason: string, expires_on: string}>}
     *
     * @throws DependencyAuditRejected
     */
    public static function parse(string $json): array
    {
        try {
            $doc = json_decode($json, true, 32, JSON_THROW_ON_ERROR);
        } catch (Throwable) {
            throw new DependencyAuditRejected('invalid_json');
        }
        if (! is_array($doc) || ($doc['schema'] ?? null) !== self::SCHEMA) {
            throw new DependencyAuditRejected('invalid_schema', 'unexpected schema');
        }
        $runId = self::str($doc['run_id'] ?? null, 64, 'run_id');
        $commit = self::str($doc['commit_sha'] ?? null, 64, 'commit_sha');
        $started = self::time($doc['started_at'] ?? null, 'started_at');
        $finished = self::time($doc['finished_at'] ?? null, 'finished_at');
        if (! is_array($doc['ecosystems'] ?? null) || ! array_is_list($doc['ecosystems']) || count($doc['ecosystems']) > 10) {
            self::fail('ecosystems');
        }
        $ecosystems = [];
        $seen = [];
        foreach ($doc['ecosystems'] as $i => $eco) {
            if (! is_array($eco) || ! in_array($eco['key'] ?? null, self::ECOSYSTEMS, true) || isset($seen[$eco['key']])) {
                self::fail("ecosystems.{$i}.key");
            }
            $seen[$eco['key']] = true;
            if (! is_int($eco['packages'] ?? null) || $eco['packages'] < 0 || ! in_array($eco['result'] ?? null, ['passed', 'failed'], true)) {
                self::fail("ecosystems.{$i}");
            }
            $duration = $eco['duration_seconds'] ?? null;
            if ($duration !== null && (! is_int($duration) || $duration < 0)) {
                self::fail("ecosystems.{$i}.duration_seconds");
            }
            if (! is_array($eco['advisories'] ?? null) || ! array_is_list($eco['advisories']) || count($eco['advisories']) > 5000) {
                self::fail("ecosystems.{$i}.advisories");
            }
            $advisories = [];
            foreach ($eco['advisories'] as $j => $a) {
                $where = "ecosystems.{$i}.advisories.{$j}";
                if (! is_array($a) || ! in_array($a['severity'] ?? null, self::SEVERITIES, true) || ! is_bool($a['dev_only'] ?? null)
                    || ! is_array($a['apps'] ?? null) || ! array_is_list($a['apps'])) {
                    self::fail($where);
                }
                $apps = [];
                foreach ($a['apps'] as $app) {
                    if (! is_string($app) || preg_match('/^[a-z0-9-]{1,40}$/', $app) !== 1) {
                        self::fail("{$where}.apps");
                    }
                    $apps[] = $app;
                }
                $fixed = $a['fixed_version'] ?? null;
                $advisories[] = [
                    'advisory_id' => self::str($a['advisory_id'] ?? null, 100, "{$where}.advisory_id"),
                    'package' => self::str($a['package'] ?? null, 214, "{$where}.package"),
                    'title' => mb_substr(is_string($a['title'] ?? null) ? trim($a['title']) : '', 0, 200),
                    'severity' => $a['severity'],
                    'installed_version' => mb_substr(is_string($a['installed_version'] ?? null) ? $a['installed_version'] : '', 0, 100),
                    'fixed_version' => $fixed === null ? null : self::str($fixed, 100, "{$where}.fixed_version"),
                    'dev_only' => $a['dev_only'],
                    'apps' => array_values(array_unique($apps)),
                ];
            }
            $ecosystems[] = ['key' => $eco['key'], 'packages' => $eco['packages'], 'result' => $eco['result'], 'duration_seconds' => $duration, 'advisories' => $advisories];
        }
        $exceptions = [];
        foreach ((array) ($doc['exceptions'] ?? []) as $k => $e) {
            if (! is_array($e) || ! is_string($e['expires_on'] ?? null) || preg_match('/^\d{4}-\d{2}-\d{2}$/', $e['expires_on']) !== 1) {
                self::fail("exceptions.{$k}");
            }
            $exceptions[] = [
                'advisory_id' => self::str($e['advisory_id'] ?? null, 100, "exceptions.{$k}.advisory_id"),
                'package' => self::str($e['package'] ?? null, 214, "exceptions.{$k}.package"),
                'reason' => mb_substr(is_string($e['reason'] ?? null) ? trim($e['reason']) : '', 0, 300),
                'expires_on' => $e['expires_on'],
            ];
        }

        return ['run_id' => $runId, 'commit_sha' => $commit, 'started_at' => $started, 'finished_at' => $finished, 'ecosystems' => $ecosystems, 'exceptions' => $exceptions];
    }

    private static function str(mixed $v, int $max, string $field): string
    {
        if (! is_string($v) || trim($v) === '' || mb_strlen($v) > $max || preg_match('/[\x00-\x1F\x7F]/', $v) === 1) {
            self::fail($field);
        }

        return trim($v);
    }

    private static function time(mixed $v, string $field): CarbonImmutable
    {
        if (! is_string($v) || strlen($v) > 40) {
            self::fail($field);
        }
        try {
            return CarbonImmutable::parse($v)->utc();
        } catch (Throwable) {
            self::fail($field);
        }
    }

    private static function fail(string $field): never
    {
        throw new DependencyAuditRejected('invalid_schema', "invalid field {$field}");
    }
}
