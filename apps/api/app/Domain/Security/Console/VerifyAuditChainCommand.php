<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\AuditChain\AuditChainRunner;
use App\Domain\Security\AuditChain\AuditSealer;
use App\Domain\Security\AuditChain\AuditVerifications;
use App\Domain\Security\SecurityDb;
use App\Domain\Shared\Http\ApiException;
use Illuminate\Console\Command;

/**
 * PHASE-9D §4.5 / P9D-20: `audit:verify-chain {--scope=incremental|full} {--tenant=}` — scheduled incremental nightly and
 * full weekly (03:00 Asia/Dhaka) on one server. Refuses while another run is queued or running (exit 1). Exit 1 when the
 * chain is broken or the run ends in error.
 */
class VerifyAuditChainCommand extends Command
{
    protected $signature = 'audit:verify-chain {--scope=incremental : incremental|full} {--tenant= : verify one tenant chain (scope tenant)}';

    protected $description = 'Verify the audit log hash chains (PHP canonical form, independent of the SQL sealer)';

    public function handle(AuditChainRunner $runner): int
    {
        if (! AuditSealer::enabled()) {
            $this->warn('AUDIT_CHAIN_ENABLED=false: nothing verified.');

            return self::SUCCESS;
        }
        $tenant = $this->option('tenant');
        $scope = (string) $this->option('scope');
        if (is_string($tenant) && $tenant !== '') {
            if (preg_match('/^[0-9A-Za-z]{26}$/', $tenant) !== 1 || ! SecurityDb::connection()->table('tenants')->where('id', strtolower($tenant))->exists()) {
                $this->error('--tenant must be the id of an existing tenant.');

                return self::INVALID;
            }
            $scope = 'tenant';
        } elseif (! in_array($scope, ['incremental', 'full'], true)) {
            $this->error('--scope must be incremental or full (use --tenant= for one tenant).');

            return self::INVALID;
        }

        try {
            $run = AuditVerifications::queue($scope, $scope === 'tenant' ? (string) $tenant : null, 'schedule', null);
        } catch (ApiException) {
            $this->error('A chain verification is already queued or running; not started.');

            return self::FAILURE;
        }
        $run = $runner->run($run);
        $this->line(sprintf('VER-%d %s: %d row(s) in %d chain(s), %d legacy row(s) skipped, %d break(s).',
            $run->number, $run->status, $run->rows_checked, $run->chains_checked, $run->legacy_rows_skipped, count((array) $run->breaks)));

        return $run->status === 'passed' ? self::SUCCESS : self::FAILURE;
    }
}
