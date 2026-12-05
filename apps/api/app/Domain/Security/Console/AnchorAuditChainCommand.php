<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\AuditChain\AuditAnchors;
use App\Domain\Security\AuditChain\AuditSealer;
use Illuminate\Console\Command;

/** PHASE-9D P9D-19: `audit:anchor` — daily 00:15 UTC on one server: checkpoints + one anchor per UTC date. */
class AnchorAuditChainCommand extends Command
{
    protected $signature = 'audit:anchor';

    protected $description = 'Write audit chain checkpoints and the daily anchor (DB, private disk, log line)';

    public function handle(AuditAnchors $anchors): int
    {
        if (! AuditSealer::enabled()) {
            $this->warn('AUDIT_CHAIN_ENABLED=false: nothing anchored.');

            return self::SUCCESS;
        }
        $out = $anchors->write();
        $this->info("Checkpoints written: {$out['checkpoints']}.");
        $this->info($out['anchor'] !== null
            ? "Anchor {$out['anchor']['anchor_date']}: {$out['anchor']['heads_count']} chain(s), {$out['anchor']['anchor_hash']}."
            : 'Today\'s anchor already exists.');

        return self::SUCCESS;
    }
}
