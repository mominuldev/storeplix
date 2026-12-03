<?php

declare(strict_types=1);

namespace App\Domain\Reports;

use Illuminate\Database\Query\Builder;
use Illuminate\Support\Facades\DB;

/**
 * PHASE-9C §2.2 (Q425): the connection report queries read from. ReportController runs a report inside using() with the
 * connection ReplicaDb chose (the app-role replica, RLS + tenant GUCs, or the default connection); everywhere else
 * (e.g. ExpenseSummary) it is the default connection, as before.
 */
final class ReportDb
{
    private static ?string $connection = null;

    public static function table(string $table): Builder
    {
        return DB::connection(self::$connection)->table($table);
    }

    /**
     * @template T
     *
     * @param  callable(): T  $callback
     * @return T
     */
    public static function using(?string $connection, callable $callback): mixed
    {
        $previous = self::$connection;
        self::$connection = $connection;
        try {
            return $callback();
        } finally {
            self::$connection = $previous;
        }
    }
}
