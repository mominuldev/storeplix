<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;
use Illuminate\Database\ConnectionInterface;

/**
 * PHASE-9D §4.3 (P9D-16, S400). Postgres: calls the SECURITY DEFINER `audit_logs_seal(limit)` on the platform connection
 * (one sealer at a time inside the database). sqlite (dev / Pest): the same algorithm in PHP in one transaction:
 * unsealed rows with created_at ≥ cutover, in (created_at, id) order; per chain (tenant id, else `platform`) the head is
 * created at seq 0 / genesis, then seq + 1, prev = head hash, hash = canonical v1, version 1, sealed_at; the head moves.
 */
final class AuditSealer
{
    public static function enabled(): bool
    {
        return (bool) config('audit.chain.enabled', true);
    }

    /** One batch. @return int rows sealed */
    public function sealBatch(int $limit): int
    {
        if (! self::enabled()) {
            return 0;
        }
        $limit = max(1, min(5000, $limit));
        $db = SecurityDb::connection();
        if ($db->getDriverName() === 'pgsql') {
            return (int) $db->selectOne('select public.audit_logs_seal(?) as n', [$limit])->n;
        }

        return $this->sealInPhp($db, $limit);
    }

    /** Batches until one seals fewer than $limit rows or the time budget is spent. @return int rows sealed */
    public function run(?int $limit = null, ?int $budgetSeconds = null): int
    {
        $limit ??= (int) config('audit.chain.seal_limit', 2000);
        $deadline = microtime(true) + max(1, $budgetSeconds ?? (int) config('audit.chain.seal_budget_seconds', 55));
        $total = 0;
        do {
            $n = $this->sealBatch($limit);
            $total += $n;
        } while ($n >= $limit && microtime(true) < $deadline);

        return $total;
    }

    private function sealInPhp(ConnectionInterface $db, int $limit): int
    {
        return (int) $db->transaction(function () use ($db, $limit): int {
            $cutover = $db->table('audit_chain_settings')->where('id', 1)->value('cutover_at');
            if ($cutover === null) {
                return 0;
            }
            $cutover = CarbonImmutable::parse((string) $cutover, 'UTC')->utc()->format('Y-m-d H:i:s');
            $rows = $db->table('audit_logs')->whereNull('row_hash')->where('created_at', '>=', $cutover)
                ->orderBy('created_at')->orderBy('id')->limit($limit)->lockForUpdate()->get();
            $now = CarbonImmutable::now();
            $heads = [];
            foreach ($rows as $row) {
                $key = $row->tenant_id !== null ? (string) $row->tenant_id : AuditCanonical::PLATFORM_CHAIN;
                if (! isset($heads[$key])) {
                    $head = $db->table('audit_chain_heads')->where('chain_key', $key)->lockForUpdate()->first();
                    if ($head === null) {
                        $db->table('audit_chain_heads')->insert(['chain_key' => $key, 'seq' => 0, 'hash' => AuditCanonical::GENESIS, 'updated_at' => $now]);
                        $heads[$key] = [0, AuditCanonical::GENESIS];
                    } else {
                        $heads[$key] = [(int) $head->seq, (string) $head->hash];
                    }
                }
                [$seq, $prev] = $heads[$key];
                $seq++;
                $hash = AuditCanonical::hash(AuditCanonical::VERSION, $key, $seq, $prev, (array) $row);
                $db->table('audit_logs')->where('id', $row->id)->whereNull('row_hash')->update([
                    'chain_key' => $key, 'chain_seq' => $seq, 'prev_hash' => $prev, 'row_hash' => $hash,
                    'hash_version' => AuditCanonical::VERSION, 'sealed_at' => $now,
                ]);
                $db->table('audit_chain_heads')->where('chain_key', $key)->update([
                    'seq' => $seq, 'hash' => $hash, 'sealed_through_created_at' => $row->created_at, 'updated_at' => $now,
                ]);
                $heads[$key] = [$seq, $hash];
            }

            return $rows->count();
        });
    }
}
