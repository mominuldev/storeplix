<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain\Jobs;

use App\Domain\Security\AuditChain\AuditChainRunner;
use App\Domain\Security\AuditChain\Models\AuditChainVerification;
use App\Domain\Security\SecurityDb;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Bus\Dispatchable;
use Illuminate\Queue\InteractsWithQueue;

/**
 * PHASE-9D P9D-20: a staff-started verification, on the `platform` queue. Platform job (no tenant): reads audit_logs
 * across tenants (AuditChainVerifier: replica when healthy, else SecurityDb). One try; a run that stalls is reaped (`timed_out`).
 */
class VerifyAuditChainJob implements ShouldQueue
{
    use Dispatchable, InteractsWithQueue, Queueable;

    public int $tries = 1;

    public int $timeout = 3600;

    public function __construct(public readonly string $verificationId)
    {
        $this->onQueue('platform');
    }

    public function handle(AuditChainRunner $runner): void
    {
        $run = SecurityDb::query(AuditChainVerification::class)->find($this->verificationId);
        if ($run !== null && $run->status === 'queued') {
            $runner->run($run);
        }
    }
}
