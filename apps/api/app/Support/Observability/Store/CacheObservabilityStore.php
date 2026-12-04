<?php

declare(strict_types=1);

namespace App\Support\Observability\Store;

use Illuminate\Contracts\Cache\Repository;

/**
 * Tests and Redis-less local runs (OBSERVABILITY_STORE=cache): hashes as arrays in a cache store. Not atomic across
 * processes and not shared across hosts — never the production store.
 */
final class CacheObservabilityStore implements ObservabilityStore
{
    private const PREFIX = 'obs-store:';

    private const DEFAULT_TTL = 86400 * 31;

    public function __construct(private readonly Repository $cache) {}

    public function increment(array $increments, array $ttls = []): void
    {
        $grouped = [];
        foreach ($increments as [$key, $field, $amount]) {
            $grouped[$key][] = [$field, $amount];
        }
        foreach ($grouped as $key => $ops) {
            $hash = $this->hash($key);
            foreach ($ops as [$field, $amount]) {
                $current = $hash[$field] ?? '0';
                $hash[$field] = is_float($amount) || str_contains($current, '.')
                    ? (string) ((float) $current + $amount)
                    : (string) ((int) $current + $amount);
            }
            $this->cache->put(self::PREFIX.$key, $hash, $ttls[$key] ?? self::DEFAULT_TTL);
        }
    }

    public function incrementCapped(string $key, string $field, string $overflowField, int $maxFields, int $amount, int $ttl): string
    {
        $hash = $this->hash($key);
        $target = array_key_exists($field, $hash) || count($hash) < $maxFields ? $field : $overflowField;
        $hash[$target] = (string) ((int) ($hash[$target] ?? '0') + $amount);
        $this->cache->put(self::PREFIX.$key, $hash, $ttl);

        return $target;
    }

    public function hash(string $key): array
    {
        $value = $this->cache->get(self::PREFIX.$key);

        return is_array($value) ? $value : [];
    }

    public function hashes(array $keys): array
    {
        $out = [];
        foreach ($keys as $key) {
            $out[$key] = $this->hash($key);
        }

        return $out;
    }

    public function putHash(string $key, array $fields, ?int $ttl = null): void
    {
        $this->cache->put(self::PREFIX.$key, array_map('strval', $fields), $ttl ?? self::DEFAULT_TTL);
    }

    public function get(string $key): ?string
    {
        $value = $this->cache->get(self::PREFIX.$key);

        return is_string($value) ? $value : null;
    }

    public function put(string $key, string $value, ?int $ttl = null): void
    {
        $this->cache->put(self::PREFIX.$key, $value, $ttl ?? self::DEFAULT_TTL);
    }

    public function forget(string ...$keys): void
    {
        foreach ($keys as $key) {
            $this->cache->forget(self::PREFIX.$key);
        }
    }

    public function ping(): float
    {
        $start = hrtime(true);
        $this->cache->get(self::PREFIX.'ping');

        return (hrtime(true) - $start) / 1e9;
    }

    public function memory(): array
    {
        return ['used' => null, 'max' => null];
    }
}
