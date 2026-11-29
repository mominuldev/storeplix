<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Support\Observability\Redactor;
use RuntimeException;

/**
 * PHASE-9B §4, S366: free text from the backup host (`error`, `notes`, check `detail`) is redacted, then truncated,
 * before it is stored. On top of Redactor::redactText (P9A-8: bearer/basic credentials, tokens, JWTs, secret query
 * parameters, cards, phones) it removes the shapes a pgBackRest / psql / curl error can carry: credentials inside URLs
 * (`postgres://user:pass@host`, `redis://:pass@host`), `--password x`, `key=value` / JSON / header secrets, AWS-style
 * keys and base64 passphrases. When a secret's end is ambiguous more text goes, never less. If a pattern cannot run
 * (PCRE error), the whole text is redacted. Plain text only — never rendered as HTML.
 */
final class BackupText
{
    /** One secret value: JSON-escaped quotes, double / single quotes (a missing end quote runs to the end), or up to the next space. */
    private const VALUE = <<<'RX'
        (?:\\++"[^"]*+"?|(?:"(?:[^"\\]++|\\.)*+(?:"|\\?\z)|'(?:[^'\\]++|\\.)*+(?:'|\\?\z))(?:[^\s,;\]})]\S*+)?|\S++)
        RX;

    private const WORD = '(?:secret|key|pass(?!(?:ed|es|ing)\b)|token|credential|authorization)';

    public static function clean(?string $text, int $max): ?string
    {
        if ($text === null) {
            return null;
        }
        try {
            $text = trim(self::redact($text));
        } catch (RuntimeException) {
            return Redactor::REDACTED;
        }
        if ($text === '') {
            return null;
        }

        return mb_strlen($text) > $max ? rtrim(mb_substr($text, 0, $max - 1)).'…' : $text;
    }

    private static function redact(string $text): string
    {
        $r = Redactor::REDACTED;
        // control characters first, so that none can split a secret the patterns below look for
        $text = self::replace('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u', '', $text);
        // credentials in URLs: scheme://[user]:secret@host, up to the LAST @ of the word (a raw password may hold / or @)
        $text = self::replace('#(://[^\s:/]*+:)\S*@#', '$1'.$r.'@', $text);
        // AWS-style access key ids (AKIA…, ASIA…)
        $text = self::replace('/\b(AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{12,20}\b/', $r, $text);
        // --password x (the = form is the next pattern) and SQL `PASSWORD 'x'`
        $text = self::replace('/(?<![A-Za-z0-9_-])(--(?!no-)[A-Za-z0-9_-]{0,60}?'.self::WORD.'[A-Za-z0-9_-]*+\s++)(?!--?[A-Za-z])'.self::VALUE.'/i', '$1'.$r, $text);
        $text = self::replace('/(\bpassword\s++)(?=["\'])'.self::VALUE.'/i', '$1'.$r, $text);
        // password=x, "password": "x", 'password' => 'x', LABEL_TOKEN: Bearer x (the scheme stays, the credential goes)
        $text = self::replace('/('.self::WORD.'[A-Za-z0-9_-]*+\\\\*+["\']?+\s*+(?:=>|[=:])\s*+(?:(?:Bearer|Basic|Digest|Token|ApiKey)\s++)?)'.self::VALUE.'/i', '$1'.$r, $text);
        // a bare 40-char AWS-style secret, or a run of 64+ base64 characters (the repository passphrase:
        // `openssl rand -base64 48`). Hex stays (git SHAs, digests), and so do lower-case paths.
        $text = self::replaceWith('#(?<![A-Za-z0-9/+])(?:[A-Za-z0-9/+]{40}|[A-Za-z0-9/+]{64,})(?![A-Za-z0-9/+=])#',
            fn (array $m) => self::looksRandom($m[0]) ? $r : $m[0], $text);
        $before = $text;
        $text = Redactor::redactText($text);
        if ($text === '' && $before !== '') {
            throw new RuntimeException('Redaction failed.'); // a PCRE error inside the shared redactor
        }

        return $text;
    }

    private static function looksRandom(string $run): bool
    {
        if (ctype_xdigit($run)) {
            return false;
        }
        $least = strlen($run) >= 64 ? 8 : 1;

        return strlen((string) self::replace('/[^A-Z]/', '', $run)) >= $least
            && strlen((string) self::replace('/[^a-z]/', '', $run)) >= $least;
    }

    private static function replace(string $pattern, string $with, string $text): string
    {
        return preg_replace($pattern, $with, $text) ?? throw new RuntimeException('Redaction failed: '.preg_last_error_msg());
    }

    /** @param callable(array<int, string>): string $with */
    private static function replaceWith(string $pattern, callable $with, string $text): string
    {
        return preg_replace_callback($pattern, $with, $text) ?? throw new RuntimeException('Redaction failed: '.preg_last_error_msg());
    }
}
