<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;

/**
 * PHASE-9D P9D-19 (S402): daily `audit:anchor`. For every chain whose head moved since its newest checkpoint, a
 * checkpoint (chain_key, seq, hash); then one anchor = sha256("sp-audit-anchor-v1\n" + "chain_key:seq:hash\n" per chain,
 * sorted by chain_key) over the newest checkpoint of every chain, stored in `audit_chain_anchors` (one per UTC date),
 * written as JSON to the private disk (`platform/audit-anchors/{date}.json`, a versioned bucket in production) and logged
 * as `audit.chain_anchor` (Loki). Rewriting history then also needs the logs and the bucket's old versions.
 */
final class AuditAnchors
{
    public const LOG_EVENT = 'audit.chain_anchor';

    /** chain_key of an `anchor_mismatch` break (it concerns every chain, not one). */
    public const BREAK_CHAIN_KEY = 'anchors';

    /**
     * Newest checkpoint per chain created at or before $at.
     *
     * @return list<array{chain_key: string, seq: int, hash: string}>
     */
    public static function headsAt(ConnectionInterface $db, string $at): array
    {
        $out = [];
        foreach ($db->table('audit_chain_checkpoints')->where('created_at', '<=', $at)->orderBy('chain_key')->orderBy('seq')->get(['chain_key', 'seq', 'hash']) as $cp) {
            $out[(string) $cp->chain_key] = ['chain_key' => (string) $cp->chain_key, 'seq' => (int) $cp->seq, 'hash' => trim((string) $cp->hash)];
        }
        ksort($out, SORT_STRING);

        return array_values($out);
    }

    /** @param list<array{chain_key: string, seq: int, hash: string}> $heads */
    public static function anchorHash(array $heads): string
    {
        $text = "sp-audit-anchor-v1\n";
        foreach ($heads as $h) {
            $text .= $h['chain_key'].':'.$h['seq'].':'.$h['hash']."\n";
        }

        return hash('sha256', $text);
    }

    /** @return array{checkpoints: int, anchor: array{anchor_date: string, heads_count: int, anchor_hash: string, object_path: string}|null} */
    public function write(?CarbonImmutable $now = null): array
    {
        $now = ($now ?? CarbonImmutable::now())->utc()->startOfSecond();
        $date = $now->format('Y-m-d');
        $db = SecurityDb::connection();
        $checkpoints = 0;
        $anchor = null;

        $db->transaction(function () use ($db, $now, $date, &$checkpoints, &$anchor): void {
            foreach ($db->table('audit_chain_heads')->where('seq', '>', 0)->orderBy('chain_key')->get(['chain_key', 'seq', 'hash']) as $head) {
                $newest = $db->table('audit_chain_checkpoints')->where('chain_key', $head->chain_key)->max('seq');
                if ($newest !== null && (int) $newest >= (int) $head->seq) {
                    continue;
                }
                $db->table('audit_chain_checkpoints')->insert([
                    'id' => strtolower((string) Str::ulid()), 'chain_key' => (string) $head->chain_key, 'seq' => (int) $head->seq,
                    'hash' => trim((string) $head->hash), 'created_at' => $now,
                ]);
                $checkpoints++;
            }
            if ($db->table('audit_chain_anchors')->where('anchor_date', $date)->exists()) {
                return;
            }
            $heads = self::headsAt($db, $now->format('Y-m-d H:i:s'));
            $hash = self::anchorHash($heads);
            $path = trim((string) config('audit.chain.anchor_prefix', 'platform/audit-anchors'), '/').'/'.$date.'.json';
            Storage::disk((string) config('storeplix.private_disk', 'local'))->put($path, (string) json_encode([
                'schema' => 'storeplix.audit-anchor.v1', 'anchor_date' => $date, 'created_at' => $now->toIso8601ZuluString(),
                'heads_count' => count($heads), 'anchor_hash' => $hash, 'heads' => $heads,
            ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
            $db->table('audit_chain_anchors')->insert([
                'id' => strtolower((string) Str::ulid()), 'anchor_date' => $date, 'heads_count' => count($heads),
                'anchor_hash' => $hash, 'object_path' => $path, 'created_at' => $now,
            ]);
            $anchor = ['anchor_date' => $date, 'heads_count' => count($heads), 'anchor_hash' => $hash, 'object_path' => $path];
        });

        if ($anchor !== null) {
            Log::info(self::LOG_EVENT, $anchor);
        }

        return ['checkpoints' => $checkpoints, 'anchor' => $anchor];
    }
}
