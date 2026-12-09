<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\Dependencies\DependencyAuditPuller;
use App\Domain\Security\Dependencies\DependencyAuditRejected;
use Illuminate\Console\Command;

/**
 * PHASE-9D §3 / P9D-24 `security:pull-dependency-audit` (hourly, one server): pulls the newest successful scheduled
 * dependency audit from GitHub. Prints the stored run id, "No new run." or the refusal reason (never file contents).
 * Empty GITHUB_AUDIT_TOKEN / GITHUB_AUDIT_REPOSITORY = nothing to do.
 */
class PullDependencyAuditCommand extends Command
{
    protected $signature = 'security:pull-dependency-audit';

    protected $description = 'Pull the newest scheduled dependency-audit report from GitHub Actions';

    public function handle(DependencyAuditPuller $puller): int
    {
        if (! DependencyAuditPuller::configured()) {
            $this->info('GITHUB_AUDIT_TOKEN / GITHUB_AUDIT_REPOSITORY not set: no pull.');

            return self::SUCCESS;
        }
        try {
            $result = $puller->pull();
        } catch (DependencyAuditRejected $e) {
            $this->error('Dependency audit rejected: '.$e->reason);

            return self::FAILURE;
        }
        $this->info($result['status'] === 'stored' ? "Stored dependency audit run {$result['run_id']}." : 'No new run.');

        return self::SUCCESS;
    }
}
