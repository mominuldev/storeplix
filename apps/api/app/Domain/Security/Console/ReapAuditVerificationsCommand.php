<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\AuditChain\AuditVerifications;
use Illuminate\Console\Command;

/** PHASE-9D §4.1: `audit:reap-verifications` — a queued/running verification without progress for 15 min → error `timed_out`. */
class ReapAuditVerificationsCommand extends Command
{
    protected $signature = 'audit:reap-verifications';

    protected $description = 'Mark stalled audit chain verifications as timed out';

    public function handle(): int
    {
        $n = AuditVerifications::reap();
        $this->info("Timed out: {$n}.");

        return self::SUCCESS;
    }
}
