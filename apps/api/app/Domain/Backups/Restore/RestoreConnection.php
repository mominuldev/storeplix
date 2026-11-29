<?php

declare(strict_types=1);

namespace App\Domain\Backups\Restore;

/**
 * PHASE-9B §8.2 / §8.4, S374: `backups:verify-restore` and `backups:export-tenant-rows` work only on a restored copy.
 * A connection is refused when it is the default connection or resolves to the same host + port + database as the
 * default (production) connection.
 */
final class RestoreConnection
{
    /** @return string|null why it is refused (null = allowed) */
    public static function refusal(string $name): ?string
    {
        $default = (string) config('database.default');
        $conf = config("database.connections.{$name}");
        if (! is_array($conf)) {
            return "Unknown connection \"{$name}\".";
        }
        if ($name === $default) {
            return 'Refusing to run against the default (production) connection.';
        }
        $base = (array) config("database.connections.{$default}", []);
        if (self::target($conf) === self::target($base)) {
            return 'Refusing: this connection points at the same database as the default (production) connection.';
        }
        if (($conf['driver'] ?? null) === 'pgsql' && (($conf['host'] ?? '') === '' || ($conf['database'] ?? '') === '')) {
            return "Connection \"{$name}\" is not configured (set DB_RESTORE_HOST / DB_RESTORE_DATABASE).";
        }

        return null;
    }

    /** @param array<string, mixed> $c */
    private static function target(array $c): string
    {
        if (($c['driver'] ?? null) === 'sqlite') {
            return 'sqlite|'.(string) ($c['database'] ?? '');
        }
        $host = (string) ($c['host'] ?? '');
        $resolved = in_array(strtolower($host), ['localhost', '127.0.0.1', '::1', ''], true) ? 'local' : strtolower((string) gethostbyname($host));

        return ($c['driver'] ?? '').'|'.$resolved.'|'.(string) ($c['port'] ?? '').'|'.(string) ($c['database'] ?? '');
    }
}
