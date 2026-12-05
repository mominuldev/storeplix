<?php

declare(strict_types=1);

namespace App\Domain\Security\Dependencies;

use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;
use Illuminate\Support\Str;

/**
 * PHASE-9D §3 (P9D-24, S406): stores a validated report — one `dependency_audit_runs` row (ecosystem summaries + counts,
 * never the raw file) and the advisories upserted on U(ecosystem, package, advisory_id): `first_seen_at` kept,
 * `last_seen_at` moved, `resolved_at` set when an advisory is absent from a newer run (cleared when it comes back);
 * `status` = `ignored` while an unexpired exception (expires_on ≥ today, UTC) matches, else `open`.
 */
final class DependencyAuditStore
{
    public static function has(string $runId): bool
    {
        return SecurityDb::connection()->table('dependency_audit_runs')->where('source_run_id', $runId)->exists();
    }

    /**
     * @param  array<string, mixed>  $report  DependencyAuditReport::parse() output
     * @return string|null the stored run id, null when that run was stored before
     */
    public function store(array $report, ?CarbonImmutable $now = null): ?string
    {
        $now ??= CarbonImmutable::now();
        $today = $now->utc()->toDateString();

        return SecurityDb::transaction(function () use ($report, $now, $today): ?string {
            $db = SecurityDb::connection();
            if ($db->table('dependency_audit_runs')->where('source_run_id', $report['run_id'])->lockForUpdate()->exists()) {
                return null;
            }
            $newest = $db->table('dependency_audit_runs')->max('finished_at');
            $isNewest = $newest === null || CarbonImmutable::parse((string) $newest, 'UTC')->lte($report['finished_at']);

            $exceptions = [];
            foreach ($report['exceptions'] as $e) {
                if ($e['expires_on'] >= $today) {
                    $exceptions[$e['advisory_id'].'|'.$e['package']] = $e;
                }
            }

            $counts = array_fill_keys(DependencyAuditReport::SEVERITIES, 0);
            $ignored = 0;
            $nextExpiry = null;
            $ecosystems = [];
            $seen = [];
            foreach ($report['ecosystems'] as $eco) {
                $ecoCounts = array_fill_keys(DependencyAuditReport::SEVERITIES, 0);
                foreach ($eco['advisories'] as $a) {
                    $key = $eco['key'].'|'.$a['package'].'|'.$a['advisory_id'];
                    if (isset($seen[$key])) {
                        continue;
                    }
                    $exception = $exceptions[$a['advisory_id'].'|'.$a['package']] ?? null;
                    $seen[$key] = [$eco['key'], $a, $exception];
                    if ($exception !== null) {
                        $ignored++;
                        $nextExpiry = $nextExpiry === null || $exception['expires_on'] < $nextExpiry ? $exception['expires_on'] : $nextExpiry;
                    } else {
                        $ecoCounts[$a['severity']]++;
                        $counts[$a['severity']]++;
                    }
                }
                $ecosystems[] = ['key' => $eco['key'], 'packages' => $eco['packages'], 'counts' => $ecoCounts, 'result' => $eco['result'], 'duration_seconds' => $eco['duration_seconds']];
            }
            $result = collect($report['ecosystems'])->contains(fn ($e) => $e['result'] === 'failed') ? 'failed' : 'passed';

            $id = strtolower((string) Str::ulid());
            $db->table('dependency_audit_runs')->insert([
                'id' => $id,
                'source_run_id' => $report['run_id'],
                'commit_sha' => $report['commit_sha'],
                'started_at' => $report['started_at'],
                'finished_at' => $report['finished_at'],
                'result' => $result,
                'ecosystems' => json_encode($ecosystems, JSON_THROW_ON_ERROR),
                'counts' => json_encode($counts, JSON_THROW_ON_ERROR),
                'ignored_count' => $ignored,
                'next_ignore_expiry' => $nextExpiry,
                'fetched_at' => $now,
            ]);

            if ($isNewest) {
                $this->advisories($seen, $now);
            }

            return (string) $report['run_id'];
        });
    }

    /** @param array<string, array{0: string, 1: array<string, mixed>, 2: array<string, string>|null}> $seen */
    private function advisories(array $seen, CarbonImmutable $now): void
    {
        $db = SecurityDb::connection();
        $existing = $db->table('dependency_advisories')->get(['id', 'ecosystem', 'package', 'advisory_id', 'resolved_at'])
            ->keyBy(fn ($r) => $r->ecosystem.'|'.$r->package.'|'.$r->advisory_id);
        foreach ($seen as $key => [$ecosystem, $a, $exception]) {
            $values = [
                'title' => $a['title'],
                'severity' => $a['severity'],
                'installed_version' => $a['installed_version'],
                'fixed_version' => $a['fixed_version'],
                'dev_only' => $a['dev_only'],
                'apps' => json_encode($a['apps'], JSON_THROW_ON_ERROR),
                'status' => $exception !== null ? 'ignored' : 'open',
                'ignored_until' => $exception['expires_on'] ?? null,
                'ignore_reason' => $exception !== null ? ($exception['reason'] !== '' ? $exception['reason'] : null) : null,
                'last_seen_at' => $now,
                'resolved_at' => null,
            ];
            $row = $existing->get($key);
            if ($row !== null) {
                $db->table('dependency_advisories')->where('id', $row->id)->update($values);
            } else {
                $db->table('dependency_advisories')->insert($values + [
                    'id' => strtolower((string) Str::ulid()), 'ecosystem' => $ecosystem, 'package' => $a['package'],
                    'advisory_id' => $a['advisory_id'], 'first_seen_at' => $now,
                ]);
            }
        }
        $gone = $existing->filter(fn ($r, $key) => ! isset($seen[$key]) && $r->resolved_at === null)->pluck('id')->all();
        foreach (array_chunk($gone, 500) as $chunk) {
            $db->table('dependency_advisories')->whereIn('id', $chunk)->update(['resolved_at' => $now]);
        }
    }
}
