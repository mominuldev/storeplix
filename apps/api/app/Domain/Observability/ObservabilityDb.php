<?php

declare(strict_types=1);

namespace App\Domain\Observability;

use App\Domain\Tenancy\Support\PlatformDb;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;

/**
 * PHASE-9A §11: incidents, incident updates and health samples are platform tables the app role has no grant on, so
 * every read and write runs on the platform connection (`pgsql_admin` with RLS on, the default connection otherwise).
 * They carry no tenant data: this is not a tenant bypass.
 */
final class ObservabilityDb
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

    /**
     * @template TModel of Model
     *
     * @param  class-string<TModel>  $model
     * @return TModel
     */
    public static function make(string $model): Model
    {
        $row = new $model;
        $row->setConnection(PlatformDb::connectionName());

        return $row;
    }

    public static function connection(): ConnectionInterface
    {
        return PlatformDb::connection();
    }

    /**
     * @template T
     *
     * @param  callable(): T  $callback
     * @return T
     */
    public static function transaction(callable $callback): mixed
    {
        return PlatformDb::connection()->transaction($callback);
    }

    public static function pgsql(): bool
    {
        return PlatformDb::connection()->getDriverName() === 'pgsql';
    }
}
