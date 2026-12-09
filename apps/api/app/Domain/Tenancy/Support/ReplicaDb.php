<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Support;

use App\Domain\Tenancy\Database\RlsSession;
use App\Domain\Tenancy\Replica\ReplicaHealth;
use App\Domain\Tenancy\Replica\ReplicaProbe;
use App\Support\Observability\Metrics\MetricsRegistry;
use Carbon\CarbonImmutable;
use Illuminate\Contracts\Database\LostConnectionDetector;
use Illuminate\Contracts\Foundation\Application;
use Illuminate\Database\Connection;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * PHASE-9C §2 (P9C-1, P9C-2, Q418, Q425, S378, S379): the ONLY way to reach the read replica. Explicit, per call site
 * (an arch test pins the allowlisted call sites); never Laravel `read`/`write` arrays.
 *
 *   $rows = app(ReplicaDb::class)->tenantRead(fn (?string $connection) => AuditLog::on($connection)->…->get());
 *   $rows = app(ReplicaDb::class)->platformRead(fn (?string $connection) => DB::connection($connection)->…);
 *
 * The callback gets the connection to read from: the replica (`pgsql_replica`, app role, RLS + tenant GUCs from
 * RlsSession; or `pgsql_admin_replica`, platform role, only where PlatformDb is allowed) or the primary (null for a tenant
 * read = the default connection; PlatformDb::connectionName() for a platform read). It must only read.
 *
 * The primary is used when: no replica is configured (DB_REPLICA_HOST empty) or the default driver is not pgsql (no
 * metric); any open primary-side connection is in a transaction (`in_transaction`) or has written in this request / job
 * (`after_write`); the replica is unreachable, not in recovery, lagging past DB_REPLICA_MAX_LAG_SECONDS or of unknown lag.
 * The health verdict is reused for ≤ 5 s (healthy) and a failure keeps reads on the primary for 30 s. A read that fails
 * on the replica connection itself (connection lost / refused, shutdown, recovery conflict) is retried ONCE on the
 * primary (`read_error`); any other error is thrown. A write attempted through the replica fails (read-only sessions)
 * and is never retried on the primary.
 */
final class ReplicaDb
{
    /** Fixed reason list of storeplix_db_replica_fallbacks_total (§2.3). */
    public const REASONS = ['in_transaction', 'after_write', 'unreachable', 'not_standby', 'lagging', 'lag_unknown', 'read_error'];

    private const CACHE_KEY = 'sp:db-replica:health';

    /** SQLSTATEs of a failed replica session (besides Laravel's lost-connection messages). Never 25006 (a write). */
    private const SESSION_STATES = ['57P01', '57P02', '57P03', '40001', '53300'];

    /** @var array{until: float, problem: string|null, lag: float|null}|null */
    private ?array $memo = null;

    public function __construct(
        private readonly Application $app,
        private readonly ReplicaProbe $probe,
        private readonly MetricsRegistry $metrics,
    ) {}

    public function configured(): bool
    {
        $name = self::appConnection();

        return config('database.connections.'.config('database.default').'.driver') === 'pgsql'
            && config("database.connections.{$name}.driver") === 'pgsql'
            && trim((string) config("database.connections.{$name}.host", '')) !== '';
    }

    /**
     * A read of tenant data inside the current TenantContext (RLS + the Eloquent tenant scope still apply).
     *
     * @template T
     *
     * @param  callable(string|null): T  $read
     * @return T
     */
    public function tenantRead(callable $read): mixed
    {
        return $this->run(false, $read);
    }

    /**
     * A cross-tenant platform read (only where PlatformDb is already allowed: admin / console code).
     *
     * @template T
     *
     * @param  callable(string|null): T  $read
     * @return T
     */
    public function platformRead(callable $read): mixed
    {
        return $this->run(true, $read);
    }

    /**
     * Moves an Eloquent builder onto the given connection (null = leave it on its own).
     *
     * @template TBuilder of Builder
     *
     * @param  TBuilder  $builder
     * @return TBuilder
     */
    public static function on(Builder $builder, ?string $connection): Builder
    {
        if ($connection === null) {
            return $builder;
        }
        $db = app('db')->connection($connection);
        $builder->getModel()->setConnection($connection);
        $query = $builder->getQuery();
        $query->connection = $db;
        $query->grammar = $db->getQueryGrammar();
        $query->processor = $db->getPostProcessor();

        return $builder;
    }

    /**
     * §2.3 gauges: null when no replica is configured; lag null when unknown. Uses the cached verdict when there is one,
     * else probes once (2 s connect timeout), so a scrape never fails or hangs on a dead replica.
     *
     * @return array{up: bool, lag: float|null}|null
     */
    public function status(): ?array
    {
        if (! $this->configured()) {
            return null;
        }
        $verdict = $this->verdict();

        return ['up' => $verdict['problem'] === null, 'lag' => $verdict['lag']];
    }

    /**
     * Request / job boundary (ResetDatabaseTenant, worker job events): forget the "has written" state of every open
     * primary-side connection, so read-your-writes is decided per request / job.
     */
    public function boundary(): void
    {
        foreach ($this->app['db']->getConnections() as $name => $connection) {
            if ($connection instanceof Connection && ! in_array($name, [self::appConnection(), self::adminConnection()], true)) {
                $connection->forgetRecordModificationState();
            }
        }
    }

    /** Forget the cached health verdict (tests, or after reconfiguring). */
    public function forget(): void
    {
        $this->memo = null;
        try {
            Cache::forget(self::CACHE_KEY);
        } catch (Throwable) {
        }
    }

    public static function appConnection(): string
    {
        return (string) config('tenancy.replica_connection', 'pgsql_replica');
    }

    public static function adminConnection(): string
    {
        return (string) config('tenancy.admin_replica_connection', 'pgsql_admin_replica');
    }

    /**
     * @template T
     *
     * @param  callable(string|null): T  $read
     * @return T
     */
    private function run(bool $platform, callable $read): mixed
    {
        $primary = $platform ? PlatformDb::connectionName() : null;
        $replica = $this->choose($platform);
        if ($replica === null) {
            return $read($primary);
        }

        try {
            return $read($replica);
        } catch (Throwable $e) {
            if (! $this->replicaFailure($e, $replica)) {
                throw $e;
            }
            $this->drop($replica);
            $this->remember(null, 'read_error');
            $this->fallback('read_error');

            return $read($primary);
        }
    }

    private function choose(bool $platform): ?string
    {
        if (! $this->configured()) {
            return null;
        }
        $replicas = [self::appConnection(), self::adminConnection()];
        foreach ($this->app['db']->getConnections() as $name => $connection) {
            if (! $connection instanceof Connection || in_array($name, $replicas, true)) {
                continue;
            }
            if ($connection->transactionLevel() > 0) {
                return $this->fallback('in_transaction');
            }
            if ($connection->hasModifiedRecords()) {
                return $this->fallback('after_write');
            }
        }
        $problem = $this->verdict()['problem'];
        if ($problem !== null) {
            return $this->fallback($problem);
        }

        // Platform reads use the platform role on the replica only where the primary would use it (RLS on).
        return $platform && $this->app->make(RlsSession::class)->enabled() ? self::adminConnection() : self::appConnection();
    }

    /** @return array{until: float, problem: string|null, lag: float|null} */
    private function verdict(): array
    {
        $now = self::now();
        if ($this->memo !== null && $this->memo['until'] > $now) {
            return $this->memo;
        }
        try {
            $shared = Cache::get(self::CACHE_KEY);
        } catch (Throwable) {
            $shared = null;
        }
        if (is_array($shared) && is_numeric($shared['until'] ?? null) && (float) $shared['until'] > $now
            && (($shared['problem'] ?? null) === null || in_array($shared['problem'], self::REASONS, true))) {
            return $this->memo = ['until' => (float) $shared['until'], 'problem' => $shared['problem'] ?? null,
                'lag' => is_numeric($shared['lag'] ?? null) ? (float) $shared['lag'] : null];
        }

        $health = $this->probe->probe(self::adminConnection());

        return $this->remember($health, $health->problem((float) config('tenancy.replica.max_lag_seconds', 10)));
    }

    /** @return array{until: float, problem: string|null, lag: float|null} */
    private function remember(?ReplicaHealth $health, ?string $problem): array
    {
        $ttl = $problem === null
            ? min(5, max(1, (int) config('tenancy.replica.health_ttl_seconds', 5)))
            : max(1, (int) config('tenancy.replica.backoff_seconds', 30));
        $verdict = ['until' => self::now() + $ttl, 'problem' => $problem, 'lag' => $health?->lagSeconds()];
        if ($problem !== null && $problem !== 'read_error' && ($this->memo === null || $this->memo['problem'] === null)) {
            Log::warning('db.replica_unhealthy', ['reason' => $problem]); // fixed event, no host or credentials
        }
        $this->memo = $verdict;
        try {
            Cache::put(self::CACHE_KEY, $verdict, $ttl);
        } catch (Throwable) {
        }

        return $verdict;
    }

    /** @return null (the caller reads from the primary) */
    private function fallback(string $reason): ?string
    {
        $this->metrics->recordReplicaFallback($reason);

        return null;
    }

    /** Seconds (ms precision) from the app clock, so tests can travel through the TTL and back-off. */
    private static function now(): float
    {
        return CarbonImmutable::now()->getTimestampMs() / 1000.0;
    }

    private function replicaFailure(Throwable $e, string $replica): bool
    {
        if (! $e instanceof QueryException || $e->getConnectionName() !== $replica) {
            return false;
        }
        $state = (string) ($e->errorInfo[0] ?? $e->getCode());
        if ($state === '25006') {
            return false; // a write through the read-only replica session: a bug, never retried on the primary
        }

        return str_starts_with($state, '08') || in_array($state, self::SESSION_STATES, true)
            || $this->app->make(LostConnectionDetector::class)->causedByLostConnection($e);
    }

    private function drop(string $replica): void
    {
        try {
            $this->app['db']->purge($replica);
        } catch (Throwable) {
        }
    }
}
