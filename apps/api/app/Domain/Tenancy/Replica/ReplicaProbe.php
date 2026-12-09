<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Replica;

/** PHASE-9C §2.1: asks the replica how it is (bound to PgReplicaProbe; tests swap in a controllable one). */
interface ReplicaProbe
{
    public function probe(string $connection): ReplicaHealth;
}
