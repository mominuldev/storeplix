<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use App\Domain\Security\AuditChain\Models\AuditChainVerification;
use App\Domain\Security\SecurityDb;
use App\Domain\Tenancy\Support\ReplicaDb;
use Carbon\CarbonImmutable;
use Illuminate\Database\ConnectionInterface;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Storage;
use Throwable;

/**
 * PHASE-9D §4.5 (P9D-20, S401): verifies sealed rows with the PHP canonical form (independent of the SQL sealer), reading
 * through ReplicaDb::platformRead (admin replica when healthy, else the platform connection). Progress, breaks and the
 * result are written on the primary (SecurityDb).
 *
 * Per chain, rows ordered by chain_seq from the start point (full: seq 1 / genesis; incremental: the newest checkpoint
 * confirmed by a passed verification, whose row must still carry the checkpoint hash): `seq_gap` (a missing seq),
 * `version_unknown` (hash_version ≠ 1), `hash_mismatch` (recomputed ≠ stored), `prev_mismatch` (prev_hash ≠ the previous
 * row's hash); then the head (`head_mismatch`) and every checkpoint in range (`checkpoint_mismatch`); full scope also
 * re-derives every anchor from the checkpoints and compares the stored anchor and the JSON object on the private disk
 * (`anchor_mismatch`). Breaks keep chain, seq, row id, action, created_at, stored + recomputed hash (≤ 20 kept).
 */
final class AuditChainVerifier
{
    public const REASONS = ['hash_mismatch', 'prev_mismatch', 'seq_gap', 'head_mismatch', 'checkpoint_mismatch', 'anchor_mismatch', 'version_unknown'];

    private const COLUMNS = ['id', 'tenant_id', 'actor_type', 'actor_id', 'action', 'subject_type', 'subject_id', 'ip', 'user_agent', 'request_id',
        'meta', 'created_at', 'chain_key', 'chain_seq', 'prev_hash', 'row_hash', 'hash_version'];

    /** @var list<array<string, mixed>> */
    private array $breaks = [];

    private int $breakCount = 0;

    private int $checked = 0;

    private int $sinceProgress = 0;

    private ?AuditChainVerification $run = null;

    public function __construct(private readonly ReplicaDb $replica) {}

    /** Runs a queued (or new) verification to the end. Never throws: errors end as status `error` (`internal`). */
    public function execute(AuditChainVerification $run): AuditChainVerification
    {
        $this->run = $run;
        try {
            $this->replica->platformRead(function (?string $connection) use ($run): void {
                $this->breaks = [];
                $this->breakCount = 0;
                $this->checked = 0;
                $this->sinceProgress = 0;
                $this->verify($run, DB::connection($connection));
            });
        } catch (Throwable $e) {
            report($e);
            $this->write(['status' => 'error', 'error_code' => 'internal', 'finished_at' => CarbonImmutable::now(), 'rows_checked' => $this->checked]);
        }

        return $run->refresh();
    }

    private function verify(AuditChainVerification $run, ConnectionInterface $read): void
    {
        $now = CarbonImmutable::now();
        $claimed = SecurityDb::connection()->table('audit_chain_verifications')->where('id', $run->id)->where('status', 'queued')
            ->update(['status' => 'running', 'started_at' => $now, 'progress_at' => $now]);
        if ($claimed === 0 && $run->refresh()->status !== 'running') {
            return; // already finished / reaped
        }

        $chains = $run->scope === 'tenant'
            ? [strtolower((string) $run->tenant_id)]
            : array_values(array_unique([
                ...$read->table('audit_chain_heads')->pluck('chain_key')->map(fn ($k) => (string) $k)->all(),
                ...$read->table('audit_chain_checkpoints')->distinct()->pluck('chain_key')->map(fn ($k) => (string) $k)->all(),
            ]));
        sort($chains);

        $starts = [];
        $total = 0;
        foreach ($chains as $key) {
            $starts[$key] = $run->scope === 'incremental' ? $this->incrementalStart($read, $key) : null;
            $head = $read->table('audit_chain_heads')->where('chain_key', $key)->value('seq');
            $total += max(0, (int) $head - (int) ($starts[$key]->seq ?? 0));
        }
        $cutover = AuditChainStatus::cutoverText();
        $legacy = $cutover === null ? 0 : (int) $read->table('audit_logs')->whereNull('row_hash')->where('created_at', '<', $cutover)
            ->when($run->scope === 'tenant', fn ($q) => $q->where('tenant_id', $run->tenant_id))->count();
        $this->write(['rows_total' => $total, 'legacy_rows_skipped' => $legacy]);

        foreach ($chains as $key) {
            $this->verifyChain($read, $key, $starts[$key], $run->scope === 'full');
        }
        if ($run->scope === 'full') {
            $this->verifyAnchors($read);
        }

        $this->write([
            'status' => $this->breakCount === 0 ? 'passed' : 'failed',
            'rows_checked' => $this->checked,
            'chains_checked' => count($chains),
            'breaks' => $this->breaks === [] ? null : $this->breaks,
            'finished_at' => CarbonImmutable::now(),
            'progress_at' => CarbonImmutable::now(),
        ]);
    }

    /** Newest checkpoint of the chain created before the start of the last passed full / incremental run. */
    private function incrementalStart(ConnectionInterface $read, string $key): ?object
    {
        $passed = $read->table('audit_chain_verifications')->where('status', 'passed')->whereIn('scope', ['full', 'incremental'])
            ->where('id', '<>', $this->run?->id)->orderByDesc('started_at')->value('started_at');
        if ($passed === null) {
            return null;
        }

        return $read->table('audit_chain_checkpoints')->where('chain_key', $key)->where('created_at', '<=', $passed)
            ->orderByDesc('seq')->first(['seq', 'hash']);
    }

    private function verifyChain(ConnectionInterface $read, string $key, ?object $start, bool $full): void
    {
        $prev = AuditCanonical::GENESIS;
        $expected = 1;
        $last = null; // [seq, hash]
        if ($start !== null) {
            $row = $read->table('audit_logs')->where('chain_key', $key)->where('chain_seq', (int) $start->seq)->first(self::COLUMNS);
            if ($row === null || trim((string) $row->row_hash) !== trim((string) $start->hash)) {
                $this->addBreak('checkpoint_mismatch', $key, (int) $start->seq, $row, trim((string) $start->hash), $row !== null ? trim((string) $row->row_hash) : null);
            }
            $prev = trim((string) $start->hash);
            $expected = (int) $start->seq + 1;
            $last = [(int) $start->seq, $prev];
        }

        $checkpoints = $read->table('audit_chain_checkpoints')->where('chain_key', $key)->where('seq', '>=', $expected)
            ->pluck('hash', 'seq')->mapWithKeys(fn ($h, $s) => [(int) $s => trim((string) $h)])->all();

        $cursor = $expected - 1;
        while (true) {
            $rows = $read->table('audit_logs')->where('chain_key', $key)->where('chain_seq', '>', $cursor)
                ->orderBy('chain_seq')->orderBy('created_at')->orderBy('id')->limit(1000)->get(self::COLUMNS);
            if ($rows->isEmpty()) {
                break;
            }
            foreach ($rows as $row) {
                $seq = (int) $row->chain_seq;
                $stored = trim((string) $row->row_hash);
                $storedPrev = trim((string) $row->prev_hash);
                if ($seq > $expected) {
                    $this->addBreak('seq_gap', $key, $expected, null, null, null);
                    $prev = $storedPrev; // resync: one break for the missing entries
                }
                if ((int) $row->hash_version !== AuditCanonical::VERSION) {
                    $this->addBreak('version_unknown', $key, $seq, $row, $stored, null);
                } else {
                    $recomputed = AuditCanonical::hash(AuditCanonical::VERSION, $key, $seq, $storedPrev, (array) $row);
                    if (! hash_equals($stored, $recomputed)) {
                        $this->addBreak('hash_mismatch', $key, $seq, $row, $stored, $recomputed);
                    }
                    if (! hash_equals($prev, $storedPrev)) {
                        $this->addBreak('prev_mismatch', $key, $seq, $row, $stored, $recomputed, $storedPrev);
                    }
                }
                if (isset($checkpoints[$seq]) && ! hash_equals($checkpoints[$seq], $stored)) {
                    $this->addBreak('checkpoint_mismatch', $key, $seq, $row, $checkpoints[$seq], $stored);
                }
                unset($checkpoints[$seq]);
                $prev = $stored;
                $expected = max($expected, $seq) + 1;
                $last = [$seq, $stored];
                $this->tick();
                $cursor = $seq;
            }
        }
        // Checkpoints beyond the last row: their rows are gone.
        foreach ($checkpoints as $seq => $hash) {
            if ($last === null || $seq > $last[0]) {
                $this->addBreak('checkpoint_mismatch', $key, (int) $seq, null, $hash, null);
            }
        }

        $head = $read->table('audit_chain_heads')->where('chain_key', $key)->first(['seq', 'hash']);
        $headSeq = $head !== null ? (int) $head->seq : null;
        $headHash = $head !== null ? trim((string) $head->hash) : null;
        $mismatch = match (true) {
            $head === null => $last !== null,
            $last === null => $headSeq !== 0,
            default => $headSeq !== $last[0] || $headHash !== $last[1],
        };
        if ($mismatch) {
            $this->addBreak('head_mismatch', $key, (int) ($headSeq ?? $last[0] ?? 0), null, $headHash, $last[1] ?? null);
        }
    }

    /** Full scope: each anchor = sha256 of the newest checkpoint per chain at its time; also the private-disk object. */
    private function verifyAnchors(ConnectionInterface $read): void
    {
        foreach ($read->table('audit_chain_anchors')->orderBy('anchor_date')->get() as $anchor) {
            $heads = AuditAnchors::headsAt($read, (string) $anchor->created_at);
            $recomputed = AuditAnchors::anchorHash($heads);
            $stored = trim((string) $anchor->anchor_hash);
            $object = null;
            try {
                $disk = Storage::disk((string) config('storeplix.private_disk', 'local'));
                if ($anchor->object_path !== null && $disk->exists((string) $anchor->object_path)) {
                    $object = json_decode((string) $disk->get((string) $anchor->object_path), true);
                }
            } catch (Throwable) {
                $object = null;
            }
            $objectHash = is_array($object) && is_string($object['anchor_hash'] ?? null) ? $object['anchor_hash'] : null;
            if (! hash_equals($stored, $recomputed) || count($heads) !== (int) $anchor->heads_count || ($objectHash !== null && ! hash_equals($objectHash, $stored))) {
                $this->addBreak('anchor_mismatch', AuditAnchors::BREAK_CHAIN_KEY, (int) $anchor->heads_count, null, $stored,
                    $objectHash !== null && ! hash_equals($objectHash, $stored) ? $objectHash : $recomputed, null, (string) $anchor->created_at);
            }
        }
    }

    private function addBreak(string $reason, string $key, int $seq, ?object $row, ?string $stored, ?string $recomputed, ?string $prev = null, ?string $at = null): void
    {
        $this->breakCount++;
        if (count($this->breaks) >= (int) config('audit.chain.max_breaks', 20)) {
            return;
        }
        $this->breaks[] = [
            'chain_key' => $key,
            'seq' => $seq,
            'entry_id' => $row !== null ? (string) $row->id : null,
            'action' => $row !== null ? (string) $row->action : null,
            'occurred_at' => $row !== null ? AuditCanonical::timestamp((string) $row->created_at) : ($at !== null ? AuditCanonical::timestamp($at) : null),
            'reason' => $reason,
            'stored_hash' => $stored,
            'recomputed_hash' => $recomputed,
            'prev_hash' => $prev ?? ($row !== null && $row->prev_hash !== null ? trim((string) $row->prev_hash) : null),
        ];
    }

    private function tick(): void
    {
        $this->checked++;
        $this->sinceProgress++;
        if ($this->sinceProgress >= max(1, (int) config('audit.chain.progress_every', 1000))) {
            $this->sinceProgress = 0;
            $this->write(['rows_checked' => $this->checked, 'progress_at' => CarbonImmutable::now()]);
        }
    }

    /** @param array<string, mixed> $values */
    private function write(array $values): void
    {
        if ($this->run === null) {
            return;
        }
        if (array_key_exists('breaks', $values) && $values['breaks'] !== null) {
            $values['breaks'] = json_encode($values['breaks'], JSON_UNESCAPED_SLASHES);
        }
        // A reaped (timed out) run stays reaped.
        SecurityDb::connection()->table('audit_chain_verifications')->where('id', $this->run->id)->whereIn('status', ['queued', 'running'])->update($values);
    }
}
