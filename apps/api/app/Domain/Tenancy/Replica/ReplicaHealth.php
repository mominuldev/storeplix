<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Replica;

/**
 * PHASE-9C §2.1: one probe of the replica, and the verdict derived from it.
 *
 * Lag = 0 only when the receive LSN equals the replay LSN AND the WAL receiver is streaming; otherwise
 * now() - pg_last_xact_replay_timestamp(). Unknown (null) = unhealthy. So an idle primary (nothing to replay, the
 * receiver streaming) is not lag, and a disconnected standby (no streaming receiver) is never 0.
 */
final readonly class ReplicaHealth
{
    public function __construct(
        public bool $reachable,
        public ?bool $inRecovery = null,
        /** receive LSN = replay LSN (and both known) */
        public ?bool $caughtUp = null,
        /** the WAL receiver reports `streaming` (null = no receiver or not visible to this role) */
        public ?bool $streaming = null,
        /** seconds since the last replayed transaction's commit time on the primary (null = none replayed yet) */
        public ?float $replayAgeSeconds = null,
    ) {}

    public static function unreachable(): self
    {
        return new self(false);
    }

    public function lagSeconds(): ?float
    {
        if (! $this->reachable || $this->inRecovery !== true) {
            return null;
        }
        if ($this->caughtUp === true && $this->streaming === true) {
            return 0.0;
        }

        return $this->replayAgeSeconds === null ? null : max(0.0, $this->replayAgeSeconds);
    }

    /** null = healthy, else the fallback reason (ReplicaDb::REASONS). */
    public function problem(float $maxLagSeconds): ?string
    {
        if (! $this->reachable) {
            return 'unreachable';
        }
        if ($this->inRecovery !== true) {
            return 'not_standby';
        }
        $lag = $this->lagSeconds();
        if ($lag === null) {
            return 'lag_unknown';
        }

        return $lag > $maxLagSeconds ? 'lagging' : null;
    }
}
