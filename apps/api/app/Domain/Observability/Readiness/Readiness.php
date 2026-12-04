<?php

declare(strict_types=1);

namespace App\Domain\Observability\Readiness;

use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\Redis;
use Illuminate\Support\Facades\Storage;
use Throwable;

/**
 * PHASE-9A §4.2 (P9A-10, P9A-33, S352): readiness checks in order — database (UPSERT + SELECT on `health_probes`
 * through the APP connection), redis (PING on the cache and queue connections when they use Redis, else skipped), queue
 * (`size('default')`), storage (put/get/delete `platform/health/probe-{node}`, cached 30 s per node), gotenberg (`/health`
 * when the PDF driver is gotenberg, cached 30 s; else skipped). Each check ≤ 2 s, total ≤ 5 s (a check that starts
 * after the budget is spent fails). Results carry names, outcomes and durations only — never hosts or messages.
 */
class Readiness
{
    public const CHECKS = ['database', 'redis', 'queue', 'storage', 'gotenberg'];

    /** @return list<array{name: string, status: string, duration_ms: int}> */
    public function run(): array
    {
        $budget = 5.0;
        $limit = (float) config('observability.readiness.check_timeout_seconds', 2);
        $started = microtime(true);
        $results = [];
        foreach (self::CHECKS as $name) {
            if (microtime(true) - $started > $budget) {
                $results[] = ['name' => $name, 'status' => 'fail', 'duration_ms' => 0];

                continue;
            }
            $t = microtime(true);
            try {
                $status = $this->check($name);
            } catch (Throwable) {
                $status = 'fail';
            }
            $seconds = microtime(true) - $t;
            if ($status === 'ok' && $seconds > $limit) {
                $status = 'fail';
            }
            $results[] = ['name' => $name, 'status' => $status, 'duration_ms' => (int) round($seconds * 1000)];
        }

        return $results;
    }

    /** @param list<array{name: string, status: string, duration_ms: int}> $checks */
    public static function ready(array $checks): bool
    {
        foreach ($checks as $check) {
            if ($check['status'] === 'fail') {
                return false;
            }
        }

        return true;
    }

    protected function check(string $name): string
    {
        return match ($name) {
            'database' => $this->database(),
            'redis' => $this->redis(),
            'queue' => $this->queue(),
            'storage' => $this->storage(),
            'gotenberg' => $this->gotenberg(),
            default => 'skipped',
        };
    }

    protected function database(): string
    {
        $now = now();

        // A transaction (a savepoint when one is already open) so a failed probe never leaves an enclosing Postgres
        // transaction aborted (SQLSTATE 25P02) for whatever runs on the connection next.
        return DB::transaction(function () use ($now): string {
            DB::table('health_probes')->upsert([['node' => self::nodeId(), 'checked_at' => $now]], ['node'], ['checked_at']);

            return DB::table('health_probes')->where('node', self::nodeId())->exists() ? 'ok' : 'fail';
        });
    }

    protected function redis(): string
    {
        $connections = [];
        if (config('cache.stores.'.config('cache.default').'.driver') === 'redis') {
            $connections[] = (string) config('cache.stores.'.config('cache.default').'.connection', 'cache');
        }
        if (config('queue.connections.'.config('queue.default').'.driver') === 'redis') {
            $connections[] = (string) config('queue.connections.'.config('queue.default').'.connection', 'default');
        }
        if ($connections === []) {
            return 'skipped';
        }
        foreach (array_unique($connections) as $connection) {
            Redis::connection($connection)->ping();
        }

        return 'ok';
    }

    protected function queue(): string
    {
        Queue::connection()->size('default');

        return 'ok';
    }

    protected function storage(): string
    {
        return $this->cached('storage', function (): string {
            $disk = Storage::disk((string) config('storeplix.media_disk', 'public'));
            $path = 'platform/health/probe-'.self::nodeId();
            $disk->put($path, 'ready');
            $ok = $disk->get($path) === 'ready';
            $disk->delete($path);

            return $ok ? 'ok' : 'fail';
        });
    }

    protected function gotenberg(): string
    {
        if (config('documents.driver') !== 'gotenberg') {
            return 'skipped';
        }

        return $this->cached('gotenberg', function (): string {
            $timeout = (int) config('observability.readiness.check_timeout_seconds', 2);
            $response = Http::connectTimeout($timeout)->timeout($timeout)->withoutRedirecting()
                ->get(rtrim((string) config('documents.gotenberg.url'), '/').'/health');

            return $response->successful() ? 'ok' : 'fail';
        });
    }

    /** Result cached 30 s per node; a cache failure just runs the check. @param callable(): string $check */
    private function cached(string $name, callable $check): string
    {
        $key = 'obs:ready:'.$name.':'.self::nodeId();
        try {
            $hit = Cache::get($key);
            if (is_string($hit)) {
                return $hit;
            }
        } catch (Throwable) {
        }
        $result = $check();
        if ($result === 'ok') {
            try {
                Cache::put($key, $result, (int) config('observability.readiness.storage_cache_seconds', 30));
            } catch (Throwable) {
            }
        }

        return $result;
    }

    public static function nodeId(): string
    {
        $configured = (string) config('observability.node_id', '');

        return $configured !== '' ? substr((string) preg_replace('/[^A-Za-z0-9._-]/', '-', $configured), 0, 64)
            : substr(hash('sha256', (string) gethostname()), 0, 16);
    }
}
