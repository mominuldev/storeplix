<?php

declare(strict_types=1);

namespace App\Support\Observability\Store;

/**
 * PHASE-9A P9A-11: shared counters, minute windows and health state. Production: Redis (connection `observability`,
 * one DB for every php-fpm worker and replica). Tests and Redis-less local runs: a cache store. Keys and labels are
 * built only from fixed sets (P9A-12) — never a tenant, store, user, host or IP.
 */
interface ObservabilityStore
{
    /**
     * One round trip: increments hash fields (float amounts use a float increment) and sets a TTL on the touched keys.
     *
     * @param  list<array{0: string, 1: string, 2: int|float}>  $increments  [key, field, amount]
     * @param  array<string, int>  $ttls  key → seconds
     */
    public function increment(array $increments, array $ttls = []): void;

    /**
     * PHASE-9D §2.5: increments $field of hash $key by $amount, but a field that doesn't exist yet is only created while
     * the hash has fewer than $maxFields fields — otherwise $overflowField is incremented instead (always allowed). Sets
     * the TTL. Returns the field that was incremented.
     */
    public function incrementCapped(string $key, string $field, string $overflowField, int $maxFields, int $amount, int $ttl): string;

    /** @return array<string, string> */
    public function hash(string $key): array;

    /**
     * @param  list<string>  $keys
     * @return array<string, array<string, string>>
     */
    public function hashes(array $keys): array;

    /** Replaces the whole hash. @param array<string, string|int|float> $fields */
    public function putHash(string $key, array $fields, ?int $ttl = null): void;

    public function get(string $key): ?string;

    public function put(string $key, string $value, ?int $ttl = null): void;

    public function forget(string ...$keys): void;

    /** Seconds the backend took to answer a no-op (Redis PING), for the Redis card. */
    public function ping(): float;

    /** @return array{used: int|null, max: int|null} Redis memory (`INFO memory`); nulls when not Redis. */
    public function memory(): array;
}
