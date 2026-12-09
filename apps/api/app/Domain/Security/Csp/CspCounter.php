<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

use App\Domain\Tenancy\Support\PlatformCache;
use App\Domain\Tenancy\Support\PlatformDb;
use App\Support\Observability\Store\ObservabilityStore;
use Carbon\CarbonImmutable;
use Carbon\CarbonInterface;
use Illuminate\Support\Str;

/**
 * PHASE-9D §2.5: grouped CSP counts. Intake increments one hash per UTC hour in the shared observability store
 * (`platform:csp-reports:{YmdH}`, TTL 48 h, ≤ `fields_per_hour` fields — further new keys fold into
 * `app|disposition|other|other|other`, see CspViolation::overflowField). `flush()` SETS the hour's totals into
 * `csp_violation_counts` (idempotent upsert on the group key); `prune()` deletes rows older than the retention.
 * The table is a platform table without an app-role grant: flush / prune run from the scheduler (admin connection).
 */
final class CspCounter
{
    public function __construct(private readonly ObservabilityStore $store) {}

    public static function key(CarbonInterface $at): string
    {
        return PlatformCache::key('csp-reports:'.$at->copy()->utc()->format('YmdH'));
    }

    /** @param list<CspViolation> $violations */
    public function record(array $violations, ?CarbonInterface $at = null): void
    {
        if ($violations === []) {
            return;
        }
        $key = self::key($at ?? CarbonImmutable::now());
        $overflowSlots = count(CspCatalog::APPS) * count(CspCatalog::DISPOSITIONS);
        $max = max(1, (int) config('security.csp.fields_per_hour', 1000) - $overflowSlots);
        $ttl = (int) config('security.csp.counter_ttl_seconds', 172800);
        $grouped = [];
        foreach ($violations as $v) {
            $grouped[$v->field()] ??= [$v, 0];
            $grouped[$v->field()][1]++;
        }
        foreach ($grouped as $field => [$v, $n]) {
            $this->store->incrementCapped($key, $field, $v->overflowField(), $max, $n, $ttl);
        }
    }

    /** Sets the totals of each of the last $hours UTC hours (current hour included). @return int rows written */
    public function flush(int $hours = 3, ?CarbonInterface $now = null): int
    {
        $now = CarbonImmutable::instance($now ?? CarbonImmutable::now())->utc()->startOfHour();
        $written = 0;
        for ($i = 0; $i < max(1, min(48, $hours)); $i++) {
            $hour = $now->subHours($i);
            $rows = [];
            foreach ($this->store->hash(self::key($hour)) as $field => $count) {
                $group = CspViolation::parseField((string) $field);
                if ($group === null || ! is_numeric($count) || (int) $count < 1) {
                    continue;
                }
                $rows[] = ['id' => (string) Str::ulid(), 'hour_start' => $hour, ...$group, 'count' => (int) $count, 'updated_at' => now()];
            }
            foreach (array_chunk($rows, 200) as $chunk) {
                PlatformDb::connection()->table('csp_violation_counts')->upsert(
                    $chunk, ['hour_start', 'app', 'disposition', 'directive', 'blocked', 'page'], ['count', 'updated_at'],
                );
                $written += count($chunk);
            }
        }

        return $written;
    }

    public function prune(?CarbonInterface $now = null): int
    {
        $cutoff = CarbonImmutable::instance($now ?? CarbonImmutable::now())->subDays((int) config('security.csp.retention_days', 30));

        return PlatformDb::connection()->table('csp_violation_counts')->where('hour_start', '<', $cutoff)->delete();
    }
}
