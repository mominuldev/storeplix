<?php

namespace App\Domain\Tenancy\Database;

use App\Domain\Tenancy\Exceptions\RlsMisconfiguredException;
use App\Domain\Tenancy\Exceptions\TenantSwitchInTransaction;
use App\Domain\Tenancy\TenantContext;
use Illuminate\Contracts\Foundation\Application;
use Illuminate\Database\Connection;

/**
 * Keeps the Postgres session variables of the app connection in step with the TenantContext and the signed-in
 * user (PHASE-5B-CONTRACT §2.5, ADR 0012):
 *
 *   app.tenant_id = TenantContext::id()   (set / run / clear)
 *   app.user_id   = the authenticated merchant (SetDatabaseUser, Authenticated / Login / Logout)
 *
 * Both are reset at request start, at job start and after each job, and re-applied whenever Laravel opens or
 * re-opens the connection (ConnectionEstablished). Only an already-open connection is written to: a connection
 * opened later gets the current state from the ConnectionEstablished listener.
 *
 * Inert unless TENANCY_RLS=true AND the default connection is Postgres (not the owner/admin connection).
 *
 * PHASE-9C §2.1 (S378): the app-role read replica connection (`pgsql_replica`, ReplicaDb) is kept in step the same way:
 * its GUCs are written on every change, at every boundary and on every (re)connect, BEFORE its first query. The GUC
 * writes use select(), not statement(), so they never mark a connection as "has written" (ReplicaDb's read-your-writes
 * rule).
 */
final class RlsSession
{
    private ?string $userId = null;

    public function __construct(private readonly Application $app) {}

    public function enabled(): bool
    {
        if (! (bool) config('tenancy.rls')) {
            return false;
        }

        $name = $this->connectionName();

        return config("database.connections.{$name}.driver") === 'pgsql'
            && ! in_array($name, [config('tenancy.owner_connection'), config('tenancy.admin_connection')], true);
    }

    /** The app connection = the default connection. */
    public function connectionName(): string
    {
        return (string) config('database.default');
    }

    public function userId(): ?string
    {
        return $this->userId;
    }

    /**
     * Refuses to switch to a DIFFERENT tenant inside an open transaction: a rollback would silently restore the
     * previous app.tenant_id while the TenantContext keeps the new one.
     */
    public function assertCanSwitch(?string $from, ?string $to): void
    {
        if ($from === null || $to === null || $from === $to) {
            return;
        }

        foreach ($this->openConnections() as $connection) {
            if ($connection->transactionLevel() > 0) {
                throw new TenantSwitchInTransaction($from, $to);
            }
        }
    }

    public function applyTenant(?string $tenantId): void
    {
        $this->each(fn (Connection $c) => $c->select("select set_config('app.tenant_id', ?, false)", [$tenantId ?? ''], false));
    }

    public function setUser(?string $userId): void
    {
        $this->userId = $userId;
        $this->each(fn (Connection $c) => $c->select("select set_config('app.user_id', ?, false)", [$userId ?? ''], false));
    }

    /** Request / job boundary: forget the user and write both GUCs from the current state. */
    public function reset(): void
    {
        $this->userId = null;
        $this->each(fn (Connection $c) => $this->write($c));
    }

    /** PHASE-9C: the app-role replica connection (ReplicaDb), kept in step like the default connection. */
    public function replicaConnectionName(): string
    {
        return (string) config('tenancy.replica_connection', 'pgsql_replica');
    }

    /**
     * TransactionRolledBack on the app connection: Postgres restored the GUCs of the (sub)transaction start; write the
     * current TenantContext / user again. A dead connection is ignored (ConnectionEstablished re-applies on reconnect).
     */
    public function rolledBack(string $name): void
    {
        if (! in_array($name, $this->appConnectionNames(), true)) {
            return;
        }
        try {
            $this->write($this->open($name));
        } catch (\Throwable) {
            // the connection is broken; the next connect applies the current state
        }
    }

    /** ConnectionEstablished (new connection, reconnect, forked child): apply the current state + role check. */
    public function connected(Connection $connection, string $name): void
    {
        if (! $this->enabled() || ! in_array($name, $this->appConnectionNames(), true)) {
            return;
        }

        $row = $connection->selectOne(
            "select set_config('app.tenant_id', ?, false) as tenant_id, set_config('app.user_id', ?, false) as user_id,
                    (select r.rolsuper from pg_roles r where r.rolname = current_user) as rolsuper,
                    (select r.rolbypassrls from pg_roles r where r.rolname = current_user) as rolbypassrls",
            [$this->tenantId() ?? '', $this->userId ?? ''],
            false,
        );

        // §2.2 boot check, second half: a superuser or BYPASSRLS role would make every policy decorative.
        // Inside `testing` RlsCoverageTest asserts the same thing instead (a failing test in api-rls).
        if ($row !== null && ($row->rolsuper || $row->rolbypassrls) && ! $this->app->environment('testing')) {
            throw new RlsMisconfiguredException('TENANCY_RLS=true but the app connects as a superuser or BYPASSRLS role.');
        }
    }

    /**
     * §2.2 boot check, first half (no query): with RLS on, DB_USERNAME must not be the schema owner.
     */
    public function assertNotOwner(): void
    {
        if (! $this->enabled() || $this->app->environment('testing')) {
            return;
        }

        $app = config('database.connections.'.$this->connectionName().'.username');
        $owner = config('database.connections.'.config('tenancy.owner_connection').'.username');

        if ($app === $owner) {
            throw new RlsMisconfiguredException('TENANCY_RLS=true but DB_USERNAME is the schema owner (set DB_OWNER_USERNAME to a different role).');
        }

        // QA 5b-1 F-L3: pgsql_admin falls back to DB_USERNAME when DB_ADMIN_USERNAME is unset. Under RLS that is the
        // app role, so console / scheduler / platform paths would silently see no rows. Refuse instead.
        $admin = config('database.connections.'.config('tenancy.admin_connection').'.username');
        if ($admin === $app) {
            throw new RlsMisconfiguredException('TENANCY_RLS=true but the platform connection uses the app role (set DB_ADMIN_USERNAME to the BYPASSRLS platform role).');
        }
    }

    private function write(?Connection $connection): void
    {
        $connection?->select(
            "select set_config('app.tenant_id', ?, false), set_config('app.user_id', ?, false)",
            [$this->tenantId() ?? '', $this->userId ?? ''],
            false,
        );
    }

    private function tenantId(): ?string
    {
        return $this->app->make(TenantContext::class)->id();
    }

    /**
     * Runs a GUC write on every open app connection. A failure on the replica connection never fails the caller: that
     * session is dropped instead, so its next use reconnects and gets the current state in connected() first (or fails
     * there, and ReplicaDb reads from the primary). Failures on the default connection are thrown as before.
     *
     * @param  callable(Connection): mixed  $write
     */
    private function each(callable $write): void
    {
        foreach ($this->openConnections() as $connection) {
            try {
                $write($connection);
            } catch (\Throwable $e) {
                if ($connection->getName() !== $this->replicaConnectionName()) {
                    throw $e;
                }
                $connection->disconnect();
            }
        }
    }

    /** @return list<string> the default connection, plus the app-role replica connection when it is Postgres */
    private function appConnectionNames(): array
    {
        $names = [$this->connectionName()];
        $replica = $this->replicaConnectionName();
        if (config("database.connections.{$replica}.driver") === 'pgsql') {
            $names[] = $replica;
        }

        return $names;
    }

    /** @return list<Connection> the already-open app connections (a connection opened later gets the state on connect) */
    private function openConnections(): array
    {
        if (! $this->enabled()) {
            return [];
        }

        return array_values(array_filter(array_map(fn (string $name) => $this->open($name), $this->appConnectionNames())));
    }

    private function open(string $name): ?Connection
    {
        if (! $this->enabled()) {
            return null;
        }

        $connection = $this->app['db']->getConnections()[$name] ?? null;

        return $connection instanceof Connection ? $connection : null;
    }
}
