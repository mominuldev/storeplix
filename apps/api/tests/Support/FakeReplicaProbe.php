<?php

declare(strict_types=1);

namespace Tests\Support;

use App\Domain\Tenancy\Replica\ReplicaHealth;
use App\Domain\Tenancy\Replica\ReplicaProbe;

/** PHASE-9C: a controllable replica health probe (the replica itself is simulated: see ReplicaFixtures). */
final class FakeReplicaProbe implements ReplicaProbe
{
    public int $calls = 0;

    public function __construct(public ReplicaHealth $health) {}

    public static function healthy(): ReplicaHealth
    {
        return new ReplicaHealth(true, true, true, true, 120.0); // idle primary: caught up and streaming
    }

    public function probe(string $connection): ReplicaHealth
    {
        $this->calls++;

        return $this->health;
    }
}
