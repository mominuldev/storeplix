<?php

declare(strict_types=1);

namespace App\Domain\Backups;

use App\Support\Observability\Redactor;

/**
 * PHASE-9B §4, S366: free text from the backup host (`error`, `notes`, check `detail`) is redacted and truncated
 * before it is stored. On top of Redactor::redactText (P9A-8: bearer/basic credentials, tokens, JWTs, secret query
 * parameters, cards, phones) it removes the shapes a pgBackRest / psql / curl error can carry: AWS-style access key
 * ids and secrets, credentials inside URLs (`postgres://user:pass@host`), `key=value` secrets (`password=…`,
 * `repo1-cipher-pass=…`, `PGPASSWORD=…`). Plain text only — never rendered as HTML.
 */
final class BackupText
{
    public static function clean(?string $text, int $max): ?string
    {
        if ($text === null) {
            return null;
        }
        $r = Redactor::REDACTED;
        // credentials in URLs: scheme://user:secret@host → scheme://user:[redacted]@host
        $text = (string) preg_replace('#([a-z][a-z0-9+.-]*://[^\s:/@]+):[^\s@/]+@#i', '$1:'.$r.'@', $text);
        // AWS-style access key ids (AKIA…, ASIA…) and 40-char secrets after a key-ish word
        $text = (string) preg_replace('/\b(AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{12,20}\b/', $r, $text);
        $text = (string) preg_replace('/((?:secret|key|pass(?:word|phrase)?|token|credential)[A-Za-z0-9_-]*\s*[=:]\s*)("[^"]*"|\'[^\']*\'|[^\s,;]+)/i', '$1'.$r, $text);
        // a bare 40-char AWS-style secret (a git SHA — 40 hex chars — stays)
        $text = (string) preg_replace_callback('/(?<![A-Za-z0-9\/+=])[A-Za-z0-9\/+]{40}(?![A-Za-z0-9\/+=])/',
            fn (array $m) => ctype_xdigit($m[0]) ? $m[0] : $r, $text);
        $text = Redactor::redactText($text);
        $text = trim((string) preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u', '', $text));
        if ($text === '') {
            return null;
        }

        return mb_strlen($text) > $max ? rtrim(mb_substr($text, 0, $max - 1)).'…' : $text;
    }
}
