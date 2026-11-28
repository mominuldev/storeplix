<?php

declare(strict_types=1);

namespace App\Domain\Observability\Health\Checks;

use Illuminate\Support\Facades\Redis;

/** PHASE-9A §5.1: the platform Redis (the connection behind cache and queues) — PING latency and `INFO memory`. */
class RedisProbe
{
    public function connectionName(): string
    {
        return (string) (config('queue.connections.redis.connection') ?: 'default');
    }

    /** Seconds for a PING. Throws when unreachable. */
    public function ping(): float
    {
        $start = hrtime(true);
        Redis::connection($this->connectionName())->ping();

        return (hrtime(true) - $start) / 1e9;
    }

    /** used / (maxmemory, else total_system_memory); null when unknown. */
    public function memoryRatio(): ?float
    {
        $info = Redis::connection($this->connectionName())->info('memory');
        $info = is_array($info) ? ($info['Memory'] ?? $info) : [];
        $used = (int) ($info['used_memory'] ?? 0);
        $max = (int) ($info['maxmemory'] ?? 0) > 0 ? (int) $info['maxmemory'] : (int) ($info['total_system_memory'] ?? 0);

        return $max > 0 && $used > 0 ? round($used / $max, 4) : null;
    }
}
