<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

/**
 * PHASE-9D §2.5: the class pill of a violation group.
 * - `extension`: blocked = extension (browser add-ons, noise);
 * - `investigate`: any `script-src*` directive with blocked `inline` / `eval` / `self` or a first-party (platform) origin;
 * - `content`: `img-src` / `media-src` / `font-src` from a non-platform origin on the storefront (merchant content);
 * - else `review`.
 */
final class CspClassifier
{
    private const CONTENT_DIRECTIVES = ['img-src', 'media-src', 'font-src'];

    public static function classify(string $app, string $directive, string $blocked): string
    {
        if ($blocked === 'extension') {
            return 'extension';
        }
        $origin = str_contains($blocked, '://');
        if (str_starts_with($directive, 'script-src')
            && (in_array($blocked, ['inline', 'eval', 'self'], true) || ($origin && CspBlocked::isPlatformOrigin($blocked)))) {
            return 'investigate';
        }
        if ($app === 'storefront' && in_array($directive, self::CONTENT_DIRECTIVES, true) && $origin && ! CspBlocked::isPlatformOrigin($blocked)) {
            return 'content';
        }

        return 'review';
    }
}
