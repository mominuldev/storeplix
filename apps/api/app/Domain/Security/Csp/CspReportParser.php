<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

use JsonException;

/**
 * PHASE-9D §2.5: parses a report body in either format and keeps only disposition, effective directive, normalised
 * blocked value and page template. Everything else (URLs, referrer, sample, source file, line, status code, user agent,
 * original policy) is dropped unread.
 *
 * - Legacy `report-uri`: `{"csp-report": {"document-uri", "effective-directive" | "violated-directive", "blocked-uri",
 *   "disposition", …}}`.
 * - Reporting API (`report-to`): `[{"type": "csp-violation", "url", "body": {"documentURL", "effectiveDirective",
 *   "blockedURL", "disposition", …}}, …]` — at most 20 items; other report types are ignored.
 */
final class CspReportParser
{
    /** @return array{violations: list<CspViolation>, dropped: array<string, int>} */
    public static function parse(string $app, string $body): array
    {
        $dropped = [];
        try {
            $data = json_decode($body, true, 8, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            return ['violations' => [], 'dropped' => ['unparseable' => 1]];
        }
        if (! is_array($data)) {
            return ['violations' => [], 'dropped' => ['unparseable' => 1]];
        }

        $violations = [];
        if (! array_is_list($data)) {
            $report = $data['csp-report'] ?? null;
            if (! is_array($report) || self::empty($report, ['effective-directive', 'violated-directive', 'blocked-uri'])) {
                return ['violations' => [], 'dropped' => ['not_csp' => 1]];
            }
            $directive = self::string($report, 'effective-directive') ?? self::firstToken(self::string($report, 'violated-directive'));
            $violations[] = self::violation($app, self::string($report, 'disposition'), $directive,
                self::string($report, 'blocked-uri'), self::string($report, 'document-uri'));

            return ['violations' => $violations, 'dropped' => $dropped];
        }

        $max = (int) config('security.csp.reports_per_body', 20);
        foreach ($data as $i => $item) {
            if ($i >= $max) {
                $dropped['over_cap'] = count($data) - $max;
                break;
            }
            $body_ = is_array($item) ? ($item['body'] ?? null) : null;
            if (! is_array($item) || ($item['type'] ?? null) !== 'csp-violation' || ! is_array($body_)
                || self::empty($body_, ['effectiveDirective', 'blockedURL'])) {
                $dropped['not_csp'] = ($dropped['not_csp'] ?? 0) + 1;

                continue;
            }
            $document = self::string($body_, 'documentURL') ?? self::string($item, 'url');
            $violations[] = self::violation($app, self::string($body_, 'disposition'), self::string($body_, 'effectiveDirective'),
                self::string($body_, 'blockedURL'), $document);
        }

        return ['violations' => $violations, 'dropped' => $dropped];
    }

    public static function violation(string $app, ?string $disposition, ?string $directive, ?string $blocked, ?string $document): CspViolation
    {
        $directive = strtolower(trim((string) $directive));

        return new CspViolation(
            $app,
            strtolower(trim((string) $disposition)) === 'report' ? 'report' : 'enforce',
            in_array($directive, CspCatalog::DIRECTIVES, true) ? $directive : 'other',
            CspBlocked::normalise($blocked, $document),
            CspPageTemplates::template($app, $document),
        );
    }

    /**
     * A report without any of the identifying string fields is not a CSP report.
     *
     * @param  array<mixed>  $a
     * @param  list<string>  $keys
     */
    private static function empty(array $a, array $keys): bool
    {
        foreach ($keys as $key) {
            if (self::string($a, $key) !== null) {
                return false;
            }
        }

        return true;
    }

    /** @param array<mixed> $a */
    private static function string(array $a, string $key): ?string
    {
        return isset($a[$key]) && is_string($a[$key]) ? $a[$key] : null;
    }

    private static function firstToken(?string $value): ?string
    {
        if ($value === null) {
            return null;
        }
        $parts = preg_split('/\s+/', trim($value));

        return is_array($parts) && $parts[0] !== '' ? $parts[0] : null;
    }
}
