<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use App\Domain\Security\AuditChain\Models\AuditChainVerification;
use App\Domain\Security\SecurityDb;
use App\Domain\Shared\Http\ApiException;
use Carbon\CarbonImmutable;
use Illuminate\Database\QueryException;
use Illuminate\Database\UniqueConstraintViolationException;

/**
 * PHASE-9D §4.1 / P9D-20: creating verification runs (single flight: the partial unique index on Postgres, a locked
 * check elsewhere), numbering (`VER-n` from a sequence on Postgres) and the timeout reaper.
 */
final class AuditVerifications
{
    public static function nextNumber(): int
    {
        $db = SecurityDb::connection();
        if ($db->getDriverName() === 'pgsql') {
            return (int) $db->selectOne("select nextval('audit_chain_verifications_number_seq') as n")->n;
        }

        return (int) $db->table('audit_chain_verifications')->max('number') + 1;
    }

    public static function active(): ?AuditChainVerification
    {
        return SecurityDb::query(AuditChainVerification::class)->whereIn('status', AuditChainVerification::ACTIVE)->orderByDesc('number')->first();
    }

    /** Newest run that finished passed or failed (error runs never decide the chain state). */
    public static function lastFinished(): ?AuditChainVerification
    {
        return SecurityDb::query(AuditChainVerification::class)->whereIn('status', AuditChainVerification::FINISHED)
            ->orderByDesc('finished_at')->orderByDesc('number')->first();
    }

    /**
     * Queues a run. 409 `verification_running` when one is queued or running.
     *
     * @throws ApiException
     */
    public static function queue(string $scope, ?string $tenantId, string $triggeredBy, ?string $staffId): AuditChainVerification
    {
        try {
            return SecurityDb::transaction(function () use ($scope, $tenantId, $triggeredBy, $staffId): AuditChainVerification {
                $db = SecurityDb::connection();
                if ($db->getDriverName() !== 'pgsql') {
                    $busy = $db->table('audit_chain_verifications')->whereIn('status', AuditChainVerification::ACTIVE)->lockForUpdate()->exists();
                    if ($busy) {
                        throw self::running();
                    }
                }
                $row = SecurityDb::query(AuditChainVerification::class)->getModel()->newInstance([
                    'number' => self::nextNumber(),
                    'scope' => $scope,
                    'tenant_id' => $tenantId !== null ? strtolower($tenantId) : null,
                    'status' => 'queued',
                    'triggered_by_type' => $triggeredBy,
                    'triggered_by_id' => $staffId,
                    'rows_checked' => 0,
                    'chains_checked' => 0,
                    'legacy_rows_skipped' => 0,
                    'queued_at' => CarbonImmutable::now(),
                ]);
                $row->setConnection(SecurityDb::name());
                $row->save();

                return $row;
            });
        } catch (UniqueConstraintViolationException) {
            throw self::running();
        } catch (QueryException $e) {
            if (($e->errorInfo[0] ?? null) === '23505') {
                throw self::running();
            }
            throw $e;
        }
    }

    public static function running(): ApiException
    {
        return new ApiException(409, 'verification_running', 'A chain verification is already running. Wait for it to finish.');
    }

    /** §4.1: a queued or running run with no progress for the timeout is marked error `timed_out`. @return int runs marked */
    public static function reap(?CarbonImmutable $now = null): int
    {
        $now ??= CarbonImmutable::now();
        $limit = $now->subSeconds(max(60, (int) config('audit.chain.verification_timeout_seconds', 900)));
        $n = 0;
        foreach (SecurityDb::query(AuditChainVerification::class)->whereIn('status', AuditChainVerification::ACTIVE)->get() as $run) {
            $last = $run->progress_at ?? $run->started_at ?? $run->queued_at;
            if ($last !== null && $last->lt($limit)) {
                $n += SecurityDb::connection()->table('audit_chain_verifications')->where('id', $run->id)
                    ->whereIn('status', AuditChainVerification::ACTIVE)
                    ->update(['status' => 'error', 'error_code' => 'timed_out', 'finished_at' => $now]);
            }
        }

        return $n;
    }
}
