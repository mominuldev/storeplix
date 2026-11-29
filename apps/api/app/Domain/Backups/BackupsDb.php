<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Domain\Tenancy\Support\PlatformDb;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;

/**
 * PHASE-9B §7 / §12.3: backup runs, restore drills and status snapshots are platform tables (no tenant data). Admin
 * reads, `health:check`, the alert rules and `backups:prune` / `backups:fake` use the platform connection
 * (`pgsql_admin` with RLS on, the default connection otherwise); the report endpoints write through the default
 * connection (the app role may SELECT and INSERT). This is not a tenant bypass.
 */
final class BackupsDb
{
    /**
     * @template TModel of Model
     *
     * @param  class-string<TModel>  $model
     * @return Builder<TModel>
     */
    public static function query(string $model): Builder
    {
        return PlatformDb::reroute($model::query());
    }

    public static function connection(): ConnectionInterface
    {
        return PlatformDb::connection();
    }

    public static function pgsql(): bool
    {
        return PlatformDb::connection()->getDriverName() === 'pgsql';
    }
}
