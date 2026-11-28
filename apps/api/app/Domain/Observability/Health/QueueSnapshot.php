<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health;

use App\Domain\Tenancy\Support\PlatformDb;
use Illuminate\Queue\DatabaseQueue;
use Illuminate\Queue\RedisQueue;
use Illuminate\Support\Facades\Queue;
use Throwable;

/**
 * PHASE-9A §5.1 / §5.4: per queue — ready jobs (delayed jobs not counted), the oldest ready job's age (from the
 * `pushedAt` every payload carries, else `createdAt`) and failed jobs in 24 h. Redis queues: LLEN + LINDEX 0 on
 * `queues:{name}`; database queues: unreserved rows available now. `feeds` reads its own connection when configured.
 * A queue that can't be read reports nulls (never an exception text).
 */
final class QueueSnapshot
{
    /** @return array{checked_at: string, queues: array<string, array{jobs: int|null, oldest_job_age_seconds: int|null, failed_jobs_24h: int}>} */
    public function take(): array
    {
        $now = time();
        $failed = $this->failed24h();
        $queues = [];
        foreach (ComponentCatalog::QUEUES as $name) {
            $queues[$name] = ['jobs' => null, 'oldest_job_age_seconds' => null, 'failed_jobs_24h' => (int) ($failed[$name] ?? 0)];
            try {
                [$jobs, $oldest] = $this->read($name, $now);
                $queues[$name]['jobs'] = $jobs;
                $queues[$name]['oldest_job_age_seconds'] = $oldest;
            } catch (Throwable) {
                // unreadable queue: nulls
            }
        }

        return ['checked_at' => gmdate('Y-m-d\TH:i:s\Z', $now), 'queues' => $queues];
    }

    public static function state(?int $oldestAge): string
    {
        $warn = (int) config('observability.queues.warn_seconds', 180);
        $threshold = (int) config('observability.queues.threshold_seconds', 300);

        return match (true) {
            $oldestAge !== null && $oldestAge >= $threshold => 'over_threshold',
            $oldestAge !== null && $oldestAge >= $warn => 'warn',
            default => 'ok',
        };
    }

    /** Queue component status: over the threshold → degraded (an amber "warn" row stays operational). */
    public static function componentStatus(?int $oldestAge): string
    {
        return self::state($oldestAge) === 'over_threshold' ? 'degraded' : 'operational';
    }

    /** @return array{0: int, 1: int|null} */
    private function read(string $name, int $now): array
    {
        $connection = $name === 'feeds' ? (config('feeds.connection') ?: null) : null;
        $queue = Queue::connection($connection);

        if ($queue instanceof RedisQueue) {
            $redis = $queue->getConnection();
            $key = 'queues:'.$name;
            $jobs = (int) $redis->llen($key);
            $head = $jobs > 0 ? $redis->lindex($key, 0) : null;

            return [$jobs, is_string($head) ? self::age($head, $now) : null];
        }
        if ($queue instanceof DatabaseQueue) {
            $q = $queue->getDatabase()->table((string) config('queue.connections.database.table', 'jobs'))
                ->where('queue', $name)->whereNull('reserved_at')->where('available_at', '<=', $now);
            $jobs = (int) (clone $q)->count();
            $oldest = $jobs > 0 ? (clone $q)->min('available_at') : null;

            return [$jobs, $oldest !== null ? max(0, $now - (int) $oldest) : null];
        }

        return [0, null];
    }

    private static function age(string $payload, int $now): ?int
    {
        $data = json_decode($payload, true);
        $pushed = is_array($data) ? ($data['pushedAt'] ?? $data['createdAt'] ?? null) : null;

        return is_numeric($pushed) ? max(0, $now - (int) floor((float) $pushed)) : null;
    }

    /** @return array<string, int> */
    private function failed24h(): array
    {
        try {
            return PlatformDb::connection()->table((string) config('queue.failed.table', 'failed_jobs'))
                ->where('failed_at', '>=', now()->subDay())
                ->groupBy('queue')->selectRaw('queue, count(*) as c')->pluck('c', 'queue')->map(fn ($c) => (int) $c)->all();
        } catch (Throwable) {
            return [];
        }
    }
}
