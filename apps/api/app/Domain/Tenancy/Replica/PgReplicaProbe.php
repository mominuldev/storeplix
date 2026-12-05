<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Replica;

use Illuminate\Database\DatabaseManager;
use Throwable;

/**
 * One catalogue query on the replica (2 s connect timeout from the connection config). Any error = unreachable.
 *
 * `streaming`: pg_stat_wal_receiver.status when the role may see it (pg_read_all_stats / pg_monitor); otherwise (the
 * default for storeplix_admin) whether a WAL receiver process exists at all — its pid is visible to every role. So an
 * idle primary is not lag (receiver up, receive LSN = replay LSN) without any extra grant. A standby that lost its
 * primary has no receiver between its reconnect attempts, so it falls back to the replay-timestamp lag; the residual
 * window is a receiver that is (re)connecting at the moment of the probe (≤ the 5 s verdict TTL). With INFRA's grant
 * (infrastructure/replica/replication.sql: pg_read_all_stats to storeplix_admin, never to storeplix_app) the exact
 * `streaming` status is used and that window closes; the pid fallback only covers a database without the grant.
 */
final class PgReplicaProbe implements ReplicaProbe
{
    public function __construct(private readonly DatabaseManager $db) {}

    public function probe(string $connection): ReplicaHealth
    {
        try {
            $row = $this->db->connection($connection)->selectOne(
                "select pg_is_in_recovery() as in_recovery,
                        (pg_last_wal_receive_lsn() is not null and pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn()) as caught_up,
                        (select case when w.status is not null then w.status = 'streaming' else w.pid is not null end
                           from pg_stat_wal_receiver w limit 1) as streaming,
                        extract(epoch from (clock_timestamp() - pg_last_xact_replay_timestamp()))::float8 as replay_age",
                [],
                false,
            );
        } catch (Throwable) {
            try {
                $this->db->purge($connection);
            } catch (Throwable) {
            }

            return ReplicaHealth::unreachable();
        }

        return new ReplicaHealth(
            true,
            (bool) $row->in_recovery,
            $row->caught_up === null ? null : (bool) $row->caught_up,
            $row->streaming === null ? null : (bool) $row->streaming,
            $row->replay_age === null ? null : (float) $row->replay_age,
        );
    }
}
