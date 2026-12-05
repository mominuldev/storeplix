<?php

declare(strict_types=1);

namespace App\Domain\Security\AuditChain;

use Carbon\CarbonImmutable;
use DateTimeInterface;

/**
 * PHASE-9D §4.2 canonical form v1, PHP twin of the SQL `audit_logs_hash_v1` (independent implementation; both are pinned
 * by tests/Fixtures/audit-chain-v1.json):
 *
 *   sha256_hex("sp-audit-v1\n" || f(hash_version) || f(chain_key) || f(chain_seq) || f(prev_hash) || f(id) || f(actor_type)
 *     || f(actor_id) || f(action) || f(subject_type) || f(subject_id) || f(ip) || f(user_agent) || f(request_id)
 *     || f(meta as stored text) || f(created_at as UTC "YYYY-MM-DDTHH:MM:SS.uuuuuuZ"))
 *
 * f(NULL) = "-1:", f(v) = byte length || ":" || v (UTF-8). `tenant_id` is not part of it (P9D-17).
 */
final class AuditCanonical
{
    public const VERSION = 1;

    public const GENESIS = '0000000000000000000000000000000000000000000000000000000000000000';

    public const PLATFORM_CHAIN = 'platform';

    /** Row fields in canonical order after the chain fields. */
    public const FIELDS = ['id', 'actor_type', 'actor_id', 'action', 'subject_type', 'subject_id', 'ip', 'user_agent', 'request_id', 'meta', 'created_at'];

    private static function f(?string $value): string
    {
        return $value === null ? '-1:' : strlen($value).':'.$value;
    }

    /** Stored timestamp (DB text, assumed UTC, any sub-second precision) → "YYYY-MM-DDTHH:MM:SS.uuuuuuZ". */
    public static function timestamp(string|DateTimeInterface $value): string
    {
        $at = $value instanceof DateTimeInterface
            ? CarbonImmutable::instance($value)->utc()
            : CarbonImmutable::parse($value, 'UTC')->utc();

        return $at->format('Y-m-d\TH:i:s.u\Z');
    }

    /**
     * @param  array<string, mixed>  $row  raw column values: id, actor_type, actor_id, action, subject_type, subject_id, ip,
     *                                     user_agent, request_id, meta (stored JSON text or null), created_at (stored text)
     */
    public static function preimage(int $hashVersion, string $chainKey, int $chainSeq, string $prevHash, array $row): string
    {
        $out = "sp-audit-v1\n".self::f((string) $hashVersion).self::f($chainKey).self::f((string) $chainSeq).self::f($prevHash);
        foreach (self::FIELDS as $field) {
            $value = $row[$field] ?? null;
            if ($field === 'created_at') {
                $value = $value === null ? null : self::timestamp($value instanceof DateTimeInterface ? $value : (string) $value);
            }
            $out .= self::f($value === null ? null : (string) $value);
        }

        return $out;
    }

    /** @param array<string, mixed> $row */
    public static function hash(int $hashVersion, string $chainKey, int $chainSeq, string $prevHash, array $row): string
    {
        return hash('sha256', self::preimage($hashVersion, $chainKey, $chainSeq, $prevHash, $row));
    }
}
