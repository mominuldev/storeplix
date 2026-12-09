<?php

declare(strict_types=1);

namespace App\Domain\Tenancy\Support;

/**
 * PHASE-9D §4.6 / §5.2: `AdminAuditEntry.changes[]` from a row's meta, in this order of preference:
 *  1. `meta.diff` (AuditDiff): `{field: {before, after}}` → kind `values`, `{field: {redacted: true}}` → kind `redacted`;
 *  2. legacy `from` / `to`: field = `meta.field` (string) else `value`, kind `values`; `{plan: {from, to}}` style pairs too;
 *  3. legacy name lists `changed` / `changes` / `fields` (list of strings) → kind `changed`, no values.
 * Values are scalars or null (arrays / objects become null). Never invents values for keys AuditDiff did not record.
 */
final class AuditChanges
{
    /**
     * @param  array<string, mixed>|null  $meta
     * @return list<array{field: string, kind: string, before: string|int|float|bool|null, after: string|int|float|bool|null}>
     */
    public static function present(?array $meta): array
    {
        $meta ??= [];
        if (is_array($meta['diff'] ?? null) && $meta['diff'] !== []) {
            $out = [];
            foreach ($meta['diff'] as $field => $change) {
                if (! is_array($change)) {
                    continue;
                }
                $out[] = ($change['redacted'] ?? false) === true
                    ? ['field' => (string) $field, 'kind' => 'redacted', 'before' => null, 'after' => null]
                    : ['field' => (string) $field, 'kind' => 'values', 'before' => self::scalar($change['before'] ?? null), 'after' => self::scalar($change['after'] ?? null)];
            }

            return $out;
        }

        if (array_key_exists('from', $meta) || array_key_exists('to', $meta)) {
            if (self::isScalar($meta['from'] ?? null) && self::isScalar($meta['to'] ?? null)) {
                $field = is_string($meta['field'] ?? null) && $meta['field'] !== '' ? $meta['field'] : 'value';

                return [['field' => $field, 'kind' => 'values', 'before' => self::scalar($meta['from'] ?? null), 'after' => self::scalar($meta['to'] ?? null)]];
            }
        }

        $pairs = [];
        foreach ($meta as $key => $value) {
            if (is_string($key) && is_array($value) && array_key_exists('from', $value) && array_key_exists('to', $value)
                && self::isScalar($value['from']) && self::isScalar($value['to']) && count($value) === 2) {
                $pairs[] = ['field' => $key, 'kind' => 'values', 'before' => self::scalar($value['from']), 'after' => self::scalar($value['to'])];
            }
        }
        if ($pairs !== []) {
            return $pairs;
        }

        foreach (['changed', 'changes', 'fields'] as $key) {
            $names = $meta[$key] ?? null;
            if (is_array($names) && $names !== [] && array_is_list($names)) {
                $out = [];
                foreach ($names as $name) {
                    if (is_string($name) && $name !== '') {
                        $out[] = ['field' => $name, 'kind' => 'changed', 'before' => null, 'after' => null];
                    }
                }

                return $out;
            }
        }

        return [];
    }

    private static function isScalar(mixed $v): bool
    {
        return $v === null || is_scalar($v);
    }

    private static function scalar(mixed $v): string|int|float|bool|null
    {
        return is_scalar($v) || $v === null ? $v : null;
    }
}
