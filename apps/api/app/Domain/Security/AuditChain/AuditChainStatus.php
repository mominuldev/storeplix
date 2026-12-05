<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use App\Domain\Admin\Tenants\AdminPresenter;
use App\Domain\Security\AuditChain\Models\AuditChainVerification;
use App\Domain\Security\SecurityDb;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Cache;
use Throwable;

/**
 * PHASE-9D §4.5 / §5.1 – §5.2: the chain state for the admin API (AuditChainSummary, AuditChainVerification, the per-row
 * AuditChainState) and the facts behind the gauges and the two alert rules (P9D-23).
 */
final class AuditChainStatus
{
    private const FACTS_KEY = 'sp:audit-chain:facts';

    public static function cutover(): ?CarbonImmutable
    {
        try {
            $raw = SecurityDb::connection()->table('audit_chain_settings')->where('id', 1)->value('cutover_at');
        } catch (Throwable) {
            return null;
        }

        return $raw !== null ? CarbonImmutable::parse((string) $raw, 'UTC')->utc() : null;
    }

    /** Stored-text form of the cutover for comparisons with audit_logs.created_at (timestamp, UTC). */
    public static function cutoverText(): ?string
    {
        return self::cutover()?->format('Y-m-d H:i:s');
    }

    /**
     * Unsealed rows (capped) and the oldest one's age, cached for the gauges and the alert rule.
     *
     * @return array{unsealed: int, oldest_seconds: int|null}
     */
    public static function facts(bool $fresh = false): array
    {
        $compute = function (): array {
            $cutover = self::cutoverText();
            if ($cutover === null) {
                return ['unsealed' => 0, 'oldest_seconds' => null];
            }
            $db = SecurityDb::connection(); // cross-tenant: chain integrity facts (counts only)
            $cap = (int) config('audit.chain.unsealed_cap', 10000);
            $unsealed = (int) $db->query()->fromSub(
                $db->table('audit_logs')->select('id')->whereNull('row_hash')->where('created_at', '>=', $cutover)->limit($cap), 'u'
            )->count();
            $oldest = $unsealed > 0
                ? $db->table('audit_logs')->whereNull('row_hash')->where('created_at', '>=', $cutover)->orderBy('created_at')->value('created_at')
                : null;

            return [
                'unsealed' => min($cap, $unsealed),
                'oldest_seconds' => $oldest !== null ? max(0, CarbonImmutable::now()->getTimestamp() - CarbonImmutable::parse((string) $oldest, 'UTC')->getTimestamp()) : null,
            ];
        };
        if ($fresh) {
            return $compute();
        }

        return Cache::remember(self::FACTS_KEY, (int) config('audit.chain.gauge_cache_seconds', 60), $compute);
    }

    public static function forgetFacts(): void
    {
        Cache::forget(self::FACTS_KEY);
    }

    /**
     * The row ids named by the newest finished verification when it failed (`broken` rows).
     *
     * @return list<string>
     */
    public static function brokenIds(): array
    {
        $last = AuditVerifications::lastFinished();
        if ($last === null || $last->status !== 'failed') {
            return [];
        }

        return array_values(array_unique(array_filter(array_map(fn ($b) => is_array($b) ? ($b['entry_id'] ?? null) : null, (array) $last->breaks))));
    }

    /**
     * AuditChainState of one audit row (raw or model attributes).
     *
     * @param  list<string>  $brokenIds
     * @return array{status: string, chain_key: string|null, seq: int|null, hash: string|null, prev_hash: string|null}
     */
    public static function rowState(object $row, ?string $cutover, array $brokenIds): array
    {
        $hash = $row->row_hash ?? null;
        $created = $row->created_at instanceof \DateTimeInterface ? CarbonImmutable::instance($row->created_at)->utc()->format('Y-m-d H:i:s') : (string) $row->created_at;
        $status = match (true) {
            in_array((string) $row->id, $brokenIds, true) => 'broken',
            $hash !== null => 'sealed',
            $cutover !== null && $created >= $cutover => 'pending',
            default => 'legacy',
        };

        return [
            'status' => $status,
            'chain_key' => $hash !== null ? ($row->chain_key ?? null) : null,
            'seq' => $hash !== null && $row->chain_seq !== null ? (int) $row->chain_seq : null,
            'hash' => $hash !== null ? trim((string) $hash) : null,
            'prev_hash' => $hash !== null && ($row->prev_hash ?? null) !== null ? trim((string) $row->prev_hash) : null,
        ];
    }

    /**
     * @param  list<AuditChainVerification>  $runs
     * @return list<array<string, mixed>> AuditChainVerification
     */
    public static function presentMany(array $runs): array
    {
        $tenantIds = [];
        $userIds = [];
        foreach ($runs as $run) {
            $tenantIds[] = $run->tenant_id;
            $userIds[] = $run->triggered_by_id;
            foreach ((array) $run->breaks as $b) {
                $tenantIds[] = is_array($b) && ($b['chain_key'] ?? AuditCanonical::PLATFORM_CHAIN) !== AuditCanonical::PLATFORM_CHAIN ? ($b['chain_key'] ?? null) : null;
            }
        }
        $tenantIds = array_values(array_filter($tenantIds, fn ($id) => is_string($id) && preg_match('/^[0-9a-z]{26}$/', $id) === 1));
        $shops = AdminPresenter::shopRefs($tenantIds);
        $userIds = array_values(array_filter($userIds));
        $names = $userIds === [] ? [] : SecurityDb::connection()->table('users')->whereIn('id', $userIds)->pluck('name', 'id')->all();

        return array_map(fn (AuditChainVerification $run) => self::present($run, $shops, $names), $runs);
    }

    /**
     * @param  array<string, array{id: string, name: string, slug: string}>  $shops
     * @param  array<string, string>  $names
     * @return array<string, mixed>
     */
    public static function present(AuditChainVerification $run, array $shops = [], array $names = []): array
    {
        $running = in_array($run->status, AuditChainVerification::ACTIVE, true);
        $progress = null;
        if ($running) {
            $total = (int) ($run->rows_total ?? 0);
            $progress = $total > 0 ? max(0, min(100, intdiv($run->rows_checked * 100, $total))) : 0;
        }
        $breaks = [];
        foreach ((array) $run->breaks as $b) {
            if (! is_array($b)) {
                continue;
            }
            $key = (string) ($b['chain_key'] ?? '');
            $breaks[] = [
                'chain_key' => $key,
                'tenant' => $shops[$key] ?? null,
                'seq' => (int) ($b['seq'] ?? 0),
                'entry_id' => $b['entry_id'] ?? null,
                'action' => $b['action'] ?? null,
                'occurred_at' => isset($b['occurred_at']) ? AdminPresenter::ts($b['occurred_at']) : null,
                'reason' => (string) ($b['reason'] ?? 'hash_mismatch'),
                'stored_hash' => $b['stored_hash'] ?? null,
                'recomputed_hash' => $b['recomputed_hash'] ?? null,
                'prev_hash' => $b['prev_hash'] ?? null,
            ];
        }

        return [
            'id' => $run->id,
            'number' => $run->number,
            'scope' => $run->scope,
            'tenant' => $run->tenant_id !== null ? ($shops[$run->tenant_id] ?? ['id' => $run->tenant_id, 'name' => '', 'slug' => '']) : null,
            'status' => $run->status,
            'triggered_by' => [
                'type' => $run->triggered_by_type,
                'id' => $run->triggered_by_id,
                'name' => $run->triggered_by_id !== null ? ($names[$run->triggered_by_id] ?? null) : null,
            ],
            'rows_total' => $run->rows_total,
            'rows_checked' => $run->rows_checked,
            'chains_checked' => $run->chains_checked,
            'legacy_rows_skipped' => $run->legacy_rows_skipped,
            'progress_percent' => $progress,
            'breaks' => $breaks,
            'error_code' => $run->error_code,
            'queued_at' => AdminPresenter::ts($run->getAttribute('queued_at')),
            'started_at' => AdminPresenter::ts($run->getAttribute('started_at')),
            'finished_at' => AdminPresenter::ts($run->getAttribute('finished_at')),
        ];
    }

    /** P9D-20: next scheduled run (03:00 Asia/Dhaka, every day: incremental, Friday: full). */
    public static function nextScheduledAt(?CarbonImmutable $now = null): CarbonImmutable
    {
        $now ??= CarbonImmutable::now();
        $next = $now->setTimezone('Asia/Dhaka')->setTime(3, 0);
        if ($next->lte($now)) {
            $next = $next->addDay();
        }

        return $next->utc();
    }

    /** @return array<string, mixed> AuditChainSummary */
    public function summary(): array
    {
        $db = SecurityDb::connection();
        $current = AuditVerifications::active();
        $last = AuditVerifications::lastFinished();
        $newest = SecurityDb::query(AuditChainVerification::class)->whereIn('status', ['passed', 'failed', 'error'])
            ->orderByDesc('finished_at')->orderByDesc('number')->first();
        $present = self::presentMany(array_values(array_filter([$current, $last])));
        $currentOut = $current !== null ? $present[0] : null;
        $lastOut = $last !== null ? $present[$current !== null ? 1 : 0] : null;

        $status = match (true) {
            $current !== null => 'verifying',
            $newest === null => 'never_verified',
            $newest->status === 'error' => 'failed',
            $newest->status === 'failed' => 'broken',
            default => 'intact',
        };
        $brokenAt = null;
        if ($last !== null && $last->status === 'failed' && is_array(($last->breaks ?? [])[0] ?? null)) {
            $b = $last->breaks[0];
            $brokenAt = [
                'entry_id' => $b['entry_id'] ?? null, 'sequence' => (int) ($b['seq'] ?? 0),
                'occurred_at' => isset($b['occurred_at']) ? AdminPresenter::ts($b['occurred_at']) : null,
                'action' => $b['action'] ?? null, 'chain_key' => (string) ($b['chain_key'] ?? ''),
            ];
        }
        $source = $current ?? $last;
        $facts = self::facts();
        $cutover = self::cutover();

        return [
            'status' => $status,
            'last_verified_at' => $last !== null ? AdminPresenter::ts($last->getAttribute('finished_at')) : null,
            'entries_checked' => $source?->rows_checked,
            'entries_total' => $source?->rows_total,
            'progress_percent' => $currentOut['progress_percent'] ?? null,
            'broken_at' => $status === 'broken' ? $brokenAt : null,
            'failure_reason' => $status === 'failed' ? ($newest->error_code ?? 'internal') : null,
            'current' => $currentOut,
            'last_finished' => $lastOut,
            'next_scheduled_at' => AdminPresenter::ts(self::nextScheduledAt()),
            'chains' => (int) $db->table('audit_chain_heads')->count(),
            'unsealed_rows' => $facts['unsealed'],
            'oldest_unsealed_seconds' => $facts['oldest_seconds'],
            'legacy_rows_estimate' => $this->legacyEstimate($cutover),
            'cutover_at' => $cutover !== null ? AdminPresenter::ts($cutover) : null,
            'last_anchor_at' => AdminPresenter::ts($db->table('audit_chain_anchors')->max('created_at')),
        ];
    }

    private function legacyEstimate(?CarbonImmutable $cutover): ?int
    {
        if ($cutover === null) {
            return null;
        }

        return (int) Cache::remember('sp:audit-chain:legacy-estimate', 600, function () use ($cutover): int {
            $db = SecurityDb::connection();
            if ($db->getDriverName() === 'pgsql') {
                // Planner estimate (pg_class.reltuples) of the partition holding every pre-cutover row, else a count.
                $row = $db->selectOne("select greatest(c.reltuples, 0)::bigint as n from pg_class c where c.oid = to_regclass('public.audit_logs_legacy')");
                if ($row !== null && (int) $row->n > 0) {
                    return (int) $row->n;
                }
            }

            return (int) $db->table('audit_logs')->whereNull('row_hash')->where('created_at', '<', $cutover->format('Y-m-d H:i:s'))->count();
        });
    }
}
