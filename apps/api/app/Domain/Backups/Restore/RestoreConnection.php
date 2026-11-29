<?php

declare(strict_types=1);

namespace App\Domain\Backups\Restore;

use Illuminate\Database\Connection;
use Illuminate\Support\ConfigurationUrlParser;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;
use InvalidArgumentException;
use PDO;
use PDOException;
use Throwable;

/**
 * PHASE-9B §8.2 / §8.4, S374: `backups:verify-restore` and `backups:export-tenant-rows` work only on a restored copy.
 *
 * 1. refusal(): configuration only. Refuses the default connection and anything that resolves (URL included) to the
 *    same host + port + database.
 * 2. open(): the real servers, after connecting and again after every reconnect, before anything is read. A restored
 *    copy has production's system identifier, so a live marker decides instead: the restore connection takes a random
 *    advisory lock, and the default connection looks for it in pg_locks. Only the same running server shows it.
 *    Nothing is written on either side. Both sides work through a transaction pooler (the lock lives in one
 *    transaction; the other side runs one SELECT).
 *    - Locks do not reach a standby: a restore connection that is still in recovery (a read replica, or a copy not
 *      promoted yet) is refused, and so is a default connection that is a standby with the same system identifier.
 *    - The default connection cannot be reached (the normal drill, DB_HOST=….invalid): there is nothing to compare, so
 *      it goes on. A server that answers but cannot be checked (wrong password, no pg_hba entry) is refused.
 */
final class RestoreConnection
{
    private const PROBE = 'backups_restore_probe';

    private const PROBE_TIMEOUT_SECONDS = 5;

    private const ESCAPE = ' Correct its credentials, or run without a route to production (DB_HOST=verify.invalid, empty DB_URL).';

    /** @return string|null why it is refused by its configuration (null = allowed so far; open() checks the servers) */
    public static function refusal(string $name): ?string
    {
        $default = (string) config('database.default');
        if (! is_array(config("database.connections.{$name}"))) {
            return "Unknown connection \"{$name}\".";
        }
        if ($name === $default) {
            return 'Refusing to run against the default (production) connection.';
        }
        try {
            $conf = self::resolved($name);
            $base = self::resolved($default);
        } catch (InvalidArgumentException) {
            return 'Refusing: a database URL is malformed, so the connections cannot be compared.';
        }
        if (array_intersect(self::targets($conf), self::targets($base)) !== []) {
            return 'Refusing: this connection points at the same database as the default (production) connection.';
        }
        if (($conf['driver'] ?? null) !== 'pgsql') {
            return null;
        }
        if (($conf['host'] ?? '') === '' || ($conf['database'] ?? '') === '') {
            return "Connection \"{$name}\" is not configured (set DB_RESTORE_HOST / DB_RESTORE_DATABASE).";
        }
        // With several hosts, the server that was checked may not be the one that is read.
        if (isset($conf['read']) || isset($conf['write']) || ! is_string($conf['host']) || str_contains($conf['host'], ',')) {
            return "Connection \"{$name}\" must point at exactly one host.";
        }

        return null;
    }

    public static function driver(string $name): string
    {
        return (string) (self::resolved($name)['driver'] ?? '');
    }

    /**
     * Opens the restored copy, read-only on PostgreSQL, after refusal() and the live check.
     *
     * @param  array<string, string>  $settings  more server settings for every session (e.g. statement_timeout)
     * @param  string|null  $compare  a source connection the copy must not be, either
     *
     * @throws RestoreRefused
     */
    public static function open(string $name, array $settings = [], ?string $compare = null): Connection
    {
        if (($why = self::refusal($name)) !== null) {
            throw new RestoreRefused($why);
        }
        if ($compare !== null && ! is_array(config("database.connections.{$compare}"))) {
            throw new RestoreRefused("Unknown connection \"{$compare}\".");
        }
        if ($compare !== null && array_intersect(self::targets(self::resolved($name)), self::targets(self::resolved($compare))) !== []) {
            throw new RestoreRefused('Refusing: the restored copy and the comparison source are the same database.');
        }
        if (self::driver($name) !== 'pgsql') {
            return DB::connection($name);
        }
        self::applySettings($name, ['default_transaction_read_only' => 'on'] + $settings);
        DB::purge($name);
        $db = DB::connection($name);
        // Laravel reconnects on its own: the new session may reach another server, so it is checked too.
        $db->setReconnector(function (Connection $connection) use ($name, $compare): void {
            DB::reconnect($name);
            self::check($connection, $compare);
        });
        self::check($db, $compare);

        return $db;
    }

    /**
     * Makes every session of this connection read-only, with the given settings. They travel as connection options, so
     * a reconnect keeps them (a plain SET would be lost: Laravel treats 25006 "read-only transaction" as a lost
     * connection, reconnects and runs the write again).
     *
     * @param  array<string, string>  $settings
     */
    public static function readOnly(Connection $db, array $settings = []): void
    {
        self::applySettings((string) $db->getName(), ['default_transaction_read_only' => 'on'] + $settings);
        $db->disconnect();
        $db->reconnect();
    }

    /** @param array<string, string> $settings */
    private static function applySettings(string $name, array $settings): void
    {
        $conf = self::resolved($name);
        config(["database.connections.{$name}" => ['server_options' => $settings + (array) ($conf['server_options'] ?? [])] + $conf]);
    }

    private static function check(Connection $db, ?string $compare): void
    {
        try {
            self::assertNotProduction($db->getPdo(), $compare);
        } catch (Throwable $e) {
            $db->disconnect(); // never leave an unchecked session behind; the next query is checked again
            throw $e;
        }
    }

    private static function assertNotProduction(PDO $restore, ?string $compare): void
    {
        if (self::inRecovery($restore)) {
            throw new RestoreRefused('Refusing: this server is still in recovery (a read replica, or a restored copy that has not been promoted). Promote the copy first.');
        }
        $default = (string) config('database.default');
        if (self::driver($default) === 'pgsql') {
            // Other roles of the SAME endpoint can answer when the default role's password is not here (--compare passes
            // only DB_ADMIN_*).
            $target = self::targets(self::resolved($default));
            $names = [$default];
            foreach ([$compare, (string) config('tenancy.admin_connection'), (string) config('tenancy.owner_connection')] as $other) {
                if (is_string($other) && is_array(config("database.connections.{$other}")) && self::targets(self::resolved($other)) === $target) {
                    $names[] = $other;
                }
            }
            self::compareWith($restore, array_values(array_unique($names)), 'the default (production) connection', true);
        }
        if ($compare !== null && $compare !== $default && self::driver($compare) === 'pgsql') {
            // A read replica is a fine source for counts, so only the marker matters here.
            self::compareWith($restore, [$compare], 'the comparison source', false);
        }
    }

    /** @param list<string> $names connections to one endpoint; the first that can be checked decides */
    private static function compareWith(PDO $restore, array $names, string $what, bool $refuseStandby): void
    {
        foreach ($names as $name) {
            $probe = null;
            try {
                $probe = self::probe($name);
                $same = self::sameDatabase($restore, $probe, $refuseStandby);
            } catch (PDOException $e) {
                if ($probe === null && self::unreachable($e)) { // a failed connect, not a failed query
                    return;
                }

                continue;
            } finally {
                $probe = null;
                DB::purge(self::PROBE);
            }
            if ($same === null) {
                throw new RestoreRefused("Refusing: {$what} is a standby of the same cluster, so it cannot be told apart from this connection.".self::ESCAPE);
            }
            if ($same) {
                throw new RestoreRefused("Refusing: this connection reaches the same database as {$what}.");
            }

            return;
        }
        throw new RestoreRefused("Refusing: the server of {$what} answers but could not be checked.".self::ESCAPE);
    }

    /** A fresh, short-lived session with a connect timeout; never the app's own connection. */
    private static function probe(string $name): PDO
    {
        $conf = self::resolved($name);
        $conf['options'] = [PDO::ATTR_TIMEOUT => self::PROBE_TIMEOUT_SECONDS] + (array) ($conf['options'] ?? []);
        config(['database.connections.'.self::PROBE => $conf]);
        DB::purge(self::PROBE);

        return DB::connection(self::PROBE)->getPdo();
    }

    /** null = cannot tell (a standby of the same cluster does not show the primary's locks) */
    private static function sameDatabase(PDO $restore, PDO $other, bool $refuseStandby): ?bool
    {
        $key = random_int(1, PHP_INT_MAX);
        $look = "select count(*) from pg_locks where locktype = 'advisory' and objsubid = 1
            and database = (select oid from pg_database where datname = current_database())
            and ((classid::bigint << 32) | objid::bigint) = {$key}";
        $restore->beginTransaction();
        try {
            $restore->query("select pg_advisory_xact_lock({$key})");
            if ((int) $restore->query($look)->fetchColumn() !== 1) {
                throw new RestoreRefused('Refusing: the live check does not work on this server.');
            }
            $seen = (int) $other->query($look)->fetchColumn() > 0;
        } finally {
            $restore->rollBack();
        }
        if (! $seen && $refuseStandby && self::inRecovery($other)) {
            $id = 'select system_identifier::text from pg_control_system()';

            return $restore->query($id)->fetchColumn() === $other->query($id)->fetchColumn() ? null : false;
        }

        return $seen;
    }

    private static function inRecovery(PDO $pdo): bool
    {
        return (int) $pdo->query('select pg_is_in_recovery()::int')->fetchColumn() === 1;
    }

    /**
     * Nothing answered (DNS, refused, no route, timeout), or the server is starting up or recovering from a crash. Such
     * a server takes no sessions at all, so it is not the one the restore session is open on. Anything else counts as
     * an answer. (A server that is shutting down still keeps its open sessions, so it counts as an answer too.)
     */
    private static function unreachable(PDOException $e): bool
    {
        $message = $e->getMessage();
        if (Str::contains($message, ['FATAL', 'authentication', 'password', 'pg_hba'])) {
            return Str::contains($message, ['the database system is starting up', 'the database system is in recovery mode', 'the database system is not yet accepting connections']);
        }

        return Str::contains($message, ['could not translate host name', 'Connection refused', 'timed out', 'timeout expired',
            'No route to host', 'Network is unreachable', 'Host is down', 'Host is unreachable', 'No such file or directory'], true);
    }

    /** @return array<string, mixed> the connection's settings with its `url` applied, as Laravel does */
    private static function resolved(string $name): array
    {
        return (new ConfigurationUrlParser)->parseConfiguration((array) config("database.connections.{$name}", []));
    }

    /**
     * @param  array<string, mixed>  $c  resolved settings
     * @return list<string> driver|address|port|database, one per address
     */
    private static function targets(array $c): array
    {
        $driver = (string) ($c['driver'] ?? '');
        $database = (string) ($c['connect_via_database'] ?? $c['database'] ?? '');
        if ($driver === 'sqlite') {
            return ['sqlite|'.(realpath($database) ?: $database)];
        }
        $port = (string) ($c['connect_via_port'] ?? $c['port'] ?? ($driver === 'pgsql' ? '5432' : ''));
        $hosts = [];
        foreach ([$c['host'] ?? '', $c['write']['host'] ?? [], $c['read']['host'] ?? []] as $value) {
            foreach ((array) $value as $host) {
                array_push($hosts, ...explode(',', (string) $host));
            }
        }
        $out = [];
        foreach ($hosts as $host) {
            foreach (self::addresses($host) as $address) {
                $out[] = $driver.'|'.$address.'|'.$port.'|'.$database;
            }
        }
        sort($out);

        return array_values(array_unique($out));
    }

    /** @return list<string> canonical addresses; every name of this machine is `local` (a socket path is left to the live check) */
    private static function addresses(string $host): array
    {
        $host = rtrim(strtolower(trim($host, " \t[]")), '.');
        $machine = rtrim(strtolower((string) gethostname()), '.');
        if (in_array($host, ['', 'localhost', $machine, Str::before($machine, '.')], true)) {
            return ['local'];
        }
        if (str_starts_with($host, '/') || str_starts_with($host, '@')) {
            return [$host];
        }
        $packed = @inet_pton($host);
        $found = $packed !== false ? [(string) inet_ntop($packed)] : (gethostbynamel($host) ?: [$host]);

        return array_values(array_unique(array_map(
            fn (string $ip) => in_array($ip, ['127.0.0.1', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1'], true) ? 'local' : $ip, $found)));
    }
}
