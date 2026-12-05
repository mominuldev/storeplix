<?php

declare(strict_types=1);

namespace App\Domain\Security;

use App\Domain\Tenancy\Support\PlatformDb;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Model;

/**
 * PHASE-9D §4.1 / §3 (9d-B): the audit chain tables (heads, checkpoints, anchors, verifications, settings), the dependency
 * audit tables and the findings register are platform tables without an app-role grant, so every read and write runs on
 * the platform connection (`pgsql_admin` with RLS on, the default connection otherwise). The sealer, the anchor writer and
 * the verifier read `audit_logs` across tenants here too: that is their job (platform integrity check, no tenant data
 * leaves the platform role).
 */
final class SecurityDb
{
    public static function name(): ?string
    {
        return PlatformDb::connectionName(); // cross-tenant: audit chain integrity + platform security tables
    }

    public static function connection(): ConnectionInterface
    {
        return PlatformDb::connection();
    }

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
