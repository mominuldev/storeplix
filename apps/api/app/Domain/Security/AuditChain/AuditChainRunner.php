<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use App\Domain\Security\AuditChain\Models\AuditChainVerification;
use App\Domain\Tenancy\Support\AuditLogger;

/**
 * PHASE-9D §4.5: runs a verification and records the outcome: audit row `audit_chain.verified` /
 * `audit_chain.verification_failed` (platform row, system actor; meta: number, scope, rows, chains, break reasons). The
 * gauges and the `audit_chain_broken` rule read the verification rows themselves (AuditChainMetrics).
 */
final class AuditChainRunner
{
    public function __construct(private readonly AuditChainVerifier $verifier, private readonly AuditLogger $audit) {}

    public function run(AuditChainVerification $run): AuditChainVerification
    {
        if (! AuditSealer::enabled()) {
            return $run;
        }
        $run = $this->verifier->execute($run);
        if (in_array($run->status, AuditChainVerification::FINISHED, true)) {
            $reasons = array_values(array_unique(array_map(fn ($b) => (string) ($b['reason'] ?? ''), (array) $run->breaks)));
            $this->audit->log($run->status === 'passed' ? 'audit_chain.verified' : 'audit_chain.verification_failed', null, array_filter([
                'verification' => 'VER-'.$run->number,
                'scope' => $run->scope,
                'verified_tenant_id' => $run->tenant_id,
                'rows_checked' => $run->rows_checked,
                'chains_checked' => $run->chains_checked,
                'break_reasons' => $reasons === [] ? null : $reasons,
            ], fn ($v) => $v !== null), tenantId: false, system: true);
        }

        return $run;
    }
}
