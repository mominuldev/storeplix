<?php

declare(strict_types=1);

namespace App\Domain\Security\Csp;

/**
 * PHASE-9D P9D-5 / §2.5: the document URL of a CSP report is reduced to a **page template** from a fixed route table per
 * app; ids, slugs, codes and tokens never survive because the output is always a table entry (or `other`). Query,
 * fragment, host, scheme and port are dropped before matching.
 *
 * Matching: same segment count; a literal segment must equal the path segment, a parameter segment (`[x]` storefront,
 * `:x` SPAs) matches any non-empty segment. When several entries match, the one with the most literal segments wins
 * (`/products/new` before `/products/:productId`). Tables are pinned by tests; SF / WEB / ADMIN confirm them against
 * their routers (seam in PHASE-9D §9).
 */
final class CspPageTemplates
{
    public const OTHER = 'other';

    private const MAX_PATH = 2048;

    private const MAX_SEGMENTS = 8;

    /** apps/storefront/app/** pages and page-like routes (Next App Router). */
    public const STOREFRONT = [
        '/', '/c/[slug]', '/products/[slug]', '/pages/[slug]', '/discount/[code]', '/cart', '/checkout',
        '/checkout/payment-result', '/checkout/thank-you', '/pay/[token]', '/pay/result', '/search', '/track',
        '/u/[code]', '/u/[code]/change', '/u/[code]/one-click', '/m/[code]', '/r/[code]',
        '/robots.txt', '/sitemap.xml', '/manifest.webmanifest',
    ];

    /** apps/merchant-dashboard/src/App.tsx routes. */
    public const MERCHANT = [
        '/', '/login', '/register', '/forgot-password', '/reset-password', '/invite', '/impersonate', '/s/:code',
        '/choose-shop', '/verify-phone', '/onboarding/shop', '/onboarding/theme', '/onboarding/products',
        '/onboarding/delivery', '/onboarding/payments', '/onboarding/live',
        '/online-store', '/online-store/editor', '/online-store/themes', '/online-store/brand-style', '/online-store/pages',
        '/online-store/pages/:pageId', '/online-store/navigation', '/online-store/domains', '/online-store/domains/:domainId',
        '/online-store/seo', '/online-store/media', '/online-store/shop-settings',
        '/products', '/products/new', '/products/categories', '/products/import', '/products/:productId',
        '/inventory', '/inventory/purchase-orders', '/inventory/purchase-orders/new', '/inventory/purchase-orders/:id',
        '/inventory/purchase-orders/:id/edit', '/inventory/suppliers', '/inventory/warehouses', '/inventory/transfers',
        '/inventory/transfers/:id', '/inventory/counts', '/inventory/counts/:id',
        '/customers', '/customers/:customerId', '/inbox', '/inbox/saved-replies',
        '/pos', '/pos/history', '/pos/:sessionId', '/pos/:sessionId/close',
        '/orders', '/orders/new', '/orders/print', '/orders/fraud-guard', '/orders/fraud-guard/blocked',
        '/orders/fraud-guard/log', '/orders/:orderId', '/orders/:orderId/edit', '/returns', '/returns/:returnId',
        '/shipments', '/shipments/:shipmentId',
        '/integrations', '/integrations/developer', '/integrations/sms', '/integrations/meta-pixel', '/integrations/ga4',
        '/integrations/tiktok', '/integrations/gtm', '/integrations/meta-catalog', '/integrations/google-merchant',
        '/integrations/payments/nagad', '/integrations/claude', '/integrations/ai-photos', '/integrations/:provider',
        '/marketing', '/marketing/campaigns', '/marketing/campaigns/new', '/marketing/campaigns/:campaignId',
        '/marketing/campaigns/:campaignId/edit', '/marketing/automations', '/marketing/automations/runs',
        '/marketing/automations/checkout-recovery', '/marketing/automations/:automationId', '/marketing/coupons',
        '/marketing/coupons/new', '/marketing/coupons/:couponId',
        '/reports', '/reports/sales', '/reports/profit', '/reports/delivery', '/reports/expenses',
        '/staff', '/staff/roles/new', '/staff/roles/:roleId', '/account',
        '/settings', '/settings/store', '/settings/plan', '/settings/shipping', '/settings/payments',
        '/settings/notifications', '/settings/invoices', '/settings/policies',
        '/help', '/help/categories/:slug', '/help/topics/:slug', '/help/articles/:slug', '/help/tickets',
        '/help/tickets/:ticketId', '/more',
    ];

    /** apps/super-admin/src/App.tsx routes (+ `/security`, 9d-B, P9D-29). */
    public const ADMIN = [
        '/', '/accept-invite', '/login', '/merchants', '/merchants/:id', '/billing', '/revenue', '/domains', '/sender-ids',
        '/support', '/support/:id', '/help-articles', '/help-articles/new', '/help-articles/:id', '/integration-health',
        '/integration-health/incidents', '/integration-health/incidents/:id', '/integration-health/backups',
        '/impersonations', '/team', '/audit-log', '/settings', '/settings/sms', '/security',
    ];

    /** @return list<string> */
    public static function table(string $app): array
    {
        return match ($app) {
            'storefront' => self::STOREFRONT,
            'merchant' => self::MERCHANT,
            'admin' => self::ADMIN,
            default => [],
        };
    }

    /** The page template of a document URL (absolute or path-only) for $app; `other` when nothing matches. */
    public static function template(string $app, ?string $documentUrl): string
    {
        if ($documentUrl === null || $documentUrl === '' || strlen($documentUrl) > self::MAX_PATH) {
            return self::OTHER;
        }
        $path = self::path($documentUrl);
        if ($path === null) {
            return self::OTHER;
        }
        $segments = $path === '/' ? [] : explode('/', trim($path, '/'));
        if (count($segments) > self::MAX_SEGMENTS) {
            return self::OTHER;
        }
        foreach ($segments as $s) {
            if ($s === '') {
                return self::OTHER; // `//` inside the path
            }
        }

        $best = null;
        $bestLiterals = -1;
        foreach (self::table($app) as $entry) {
            $pattern = $entry === '/' ? [] : explode('/', trim($entry, '/'));
            if (count($pattern) !== count($segments)) {
                continue;
            }
            $literals = 0;
            foreach ($pattern as $i => $p) {
                if (self::isParam($p)) {
                    continue;
                }
                if ($p !== $segments[$i]) {
                    continue 2;
                }
                $literals++;
            }
            if ($literals > $bestLiterals) {
                $best = $entry;
                $bestLiterals = $literals;
            }
        }

        return $best !== null && strlen($best) <= CspCatalog::PAGE_MAX ? $best : self::OTHER;
    }

    private static function isParam(string $segment): bool
    {
        return str_starts_with($segment, ':') || (str_starts_with($segment, '[') && str_ends_with($segment, ']'));
    }

    /** Path only (no query / fragment), trailing slash trimmed; null for non-http(s) documents (about:, data:, …). */
    private static function path(string $url): ?string
    {
        $url = trim($url);
        if (preg_match('/[\x00-\x20\x7f]/', $url) === 1) {
            return null;
        }
        if (str_starts_with($url, '/') && ! str_starts_with($url, '//')) {
            $path = explode('?', explode('#', $url, 2)[0], 2)[0];
        } else {
            $parts = parse_url($url);
            if ($parts === false || ! in_array(strtolower((string) ($parts['scheme'] ?? '')), ['http', 'https'], true) || ($parts['host'] ?? '') === '') {
                return null;
            }
            $path = (string) ($parts['path'] ?? '/');
        }
        if ($path === '') {
            $path = '/';
        }
        $path = '/'.ltrim($path, '/');

        return $path === '/' ? '/' : rtrim($path, '/');
    }
}
