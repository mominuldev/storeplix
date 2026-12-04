<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

/**
 * PHASE-9D §2.5 / P9D-5: the fixed sets of the CSP report intake (mirror of `CSP_*` in packages/types). Every stored
 * value comes from these sets, a page template table (CspPageTemplates) or a validated `scheme://host[:port]`.
 */
final class CspCatalog
{
    public const APPS = ['storefront', 'merchant', 'admin'];

    /** Apps that may post to the public `/csp-reports?app=` route (the storefront uses its own keyed route). */
    public const PUBLIC_APPS = ['merchant', 'admin'];

    public const DISPOSITIONS = ['enforce', 'report'];

    /** CSP_DIRECTIVES: effective directives kept; anything else is `other`. */
    public const DIRECTIVES = [
        'default-src', 'script-src', 'script-src-elem', 'script-src-attr', 'style-src', 'style-src-elem', 'style-src-attr',
        'img-src', 'font-src', 'connect-src', 'media-src', 'frame-src', 'child-src', 'worker-src', 'manifest-src', 'object-src',
        'base-uri', 'form-action', 'frame-ancestors', 'require-trusted-types-for', 'trusted-types', 'other',
    ];

    /** CSP_BLOCKED_KEYWORDS. */
    public const BLOCKED_KEYWORDS = ['inline', 'eval', 'wasm-eval', 'data', 'blob', 'self', 'extension', 'trusted-types-sink', 'other'];

    /** Browser-extension schemes: counted as blocked `extension` (class "Extensions"). */
    public const EXTENSION_SCHEMES = ['chrome-extension', 'moz-extension', 'safari-extension', 'safari-web-extension', 'ms-browser-extension'];

    public const CLASSES = ['extension', 'content', 'review', 'investigate'];

    /** Fixed reason set of `storeplix_csp_reports_dropped_total{reason}`. */
    public const DROP_REASONS = ['too_large', 'unparseable', 'not_csp', 'over_cap', 'invalid_app', 'rate_limited', 'store_failed'];

    public const BLOCKED_MAX = 270;

    public const PAGE_MAX = 120;
}
