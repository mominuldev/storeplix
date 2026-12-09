<?php

declare(strict_types=1);

namespace App\Support\Observability\Store;

use Illuminate\Redis\Connections\Connection;
use Illuminate\Support\Facades\Redis;

/** Production store: the `observability` Redis connection (DB REDIS_OBSERVABILITY_DB). */
final class RedisObservabilityStore implements ObservabilityStore
{
    public function __construct(private readonly string $connection = 'observability') {}

    private function redis(): Connection
    {
        return Redis::connection($this->connection);
    }

    public function increment(array $increments, array $ttls = []): void
    {
        if ($increments === [] && $ttls === []) {
            return;
        }
        $this->redis()->pipeline(function ($pipe) use ($increments, $ttls): void {
            foreach ($increments as [$key, $field, $amount]) {
                is_float($amount) ? $pipe->hIncrByFloat($key, $field, $amount) : $pipe->hIncrBy($key, $field, $amount);
            }
            foreach ($ttls as $key => $seconds) {
                $pipe->expire($key, $seconds);
            }
        });
    }

    /** Atomic (one Lua script): HEXISTS / HLEN decide the field, then HINCRBY and EXPIRE. */
    private const INCREMENT_CAPPED = <<<'LUA'
local f = ARGV[1]
if redis.call('HEXISTS', KEYS[1], f) == 0 and redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[3]) then
  f = ARGV[2]
end
redis.call('HINCRBY', KEYS[1], f, tonumber(ARGV[4]))
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[5]))
return f
LUA;

    public function incrementCapped(string $key, string $field, string $overflowField, int $maxFields, int $amount, int $ttl): string
    {
        $result = $this->redis()->eval(self::INCREMENT_CAPPED, 1, $key, $field, $overflowField, $maxFields, $amount, $ttl);

        return is_string($result) ? $result : $field;
    }

    public function hash(string $key): array
    {
        $value = $this->redis()->hGetAll($key);

        return is_array($value) ? array_map('strval', $value) : [];
    }

    public function hashes(array $keys): array
    {
        if ($keys === []) {
            return [];
        }
        $results = $this->redis()->pipeline(function ($pipe) use ($keys): void {
            foreach ($keys as $key) {
                $pipe->hGetAll($key);
            }
        });
        $out = [];
        foreach (array_values($keys) as $i => $key) {
            $out[$key] = is_array($results[$i] ?? null) ? array_map('strval', $results[$i]) : [];
        }

        return $out;
    }

    public function putHash(string $key, array $fields, ?int $ttl = null): void
    {
        $this->redis()->transaction(function ($tx) use ($key, $fields, $ttl): void {
            $tx->del($key);
            if ($fields !== []) {
                $tx->hMSet($key, array_map('strval', $fields));
                if ($ttl !== null) {
                    $tx->expire($key, $ttl);
                }
            }
        });
    }

    public function get(string $key): ?string
    {
        $value = $this->redis()->get($key);

        return is_string($value) ? $value : null;
    }

    public function put(string $key, string $value, ?int $ttl = null): void
    {
        $ttl === null ? $this->redis()->set($key, $value) : $this->redis()->setex($key, $ttl, $value);
    }

    public function forget(string ...$keys): void
    {
        if ($keys !== []) {
            $this->redis()->del(...$keys);
        }
    }

    public function ping(): float
    {
        $start = hrtime(true);
        $this->redis()->ping();

        return (hrtime(true) - $start) / 1e9;
    }

    public function memory(): array
    {
        $info = $this->redis()->info('memory');
        $info = is_array($info) ? ($info['Memory'] ?? $info) : [];
        $used = isset($info['used_memory']) ? (int) $info['used_memory'] : null;
        $max = isset($info['maxmemory']) && (int) $info['maxmemory'] > 0 ? (int) $info['maxmemory']
            : (isset($info['total_system_memory']) && (int) $info['total_system_memory'] > 0 ? (int) $info['total_system_memory'] : null);

        return ['used' => $used, 'max' => $max];
    }
}
