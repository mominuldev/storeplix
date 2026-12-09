<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

/** One normalised CSP report: only these five values are ever counted (PHASE-9D P9D-5, S391). */
final class CspViolation
{
    public function __construct(
        public readonly string $app,
        public readonly string $disposition,
        public readonly string $directive,
        public readonly string $blocked,
        public readonly string $page,
    ) {}

    /** Hash field of the hourly counter: `app|disposition|directive|blocked|page` (no value can contain `|`). */
    public function field(): string
    {
        return implode('|', [$this->app, $this->disposition, $this->directive, $this->blocked, $this->page]);
    }

    /** Overflow field once an hour holds the field cap: blocked and page folded into `other`. */
    public function overflowField(): string
    {
        return implode('|', [$this->app, $this->disposition, 'other', 'other', 'other']);
    }

    /** @return array{app: string, disposition: string, directive: string, blocked: string, page: string}|null */
    public static function parseField(string $field): ?array
    {
        $parts = explode('|', $field);
        if (count($parts) !== 5) {
            return null;
        }
        [$app, $disposition, $directive, $blocked, $page] = $parts;
        if (! in_array($app, CspCatalog::APPS, true) || ! in_array($disposition, CspCatalog::DISPOSITIONS, true)
            || ! in_array($directive, CspCatalog::DIRECTIVES, true) || $blocked === '' || strlen($blocked) > CspCatalog::BLOCKED_MAX
            || $page === '' || strlen($page) > CspCatalog::PAGE_MAX) {
            return null;
        }

        return compact('app', 'disposition', 'directive', 'blocked', 'page');
    }
}
