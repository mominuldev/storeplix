/**
 * PHASE-9D §2.5 / P9D-5 (S391): the merchant SPA's page-template table for CSP report grouping.
 *
 * A CSP report's document URL is reduced to one of these templates before anything is counted, so ids, slugs, codes
 * and tokens never reach storage; anything that matches no template is `other`. The API keeps its own copy for
 * `app=merchant` (`App\Domain\Security\Csp`); this list is the source it mirrors, and `__tests__/csp.test.tsx` pins it to
 * the router in `App.tsx` (every route, nothing else; `/returns/:returnId?` is listed as its two forms).
 */
export const MERCHANT_CSP_ROUTE_TEMPLATES: readonly string[] = [
  '/',
  // auth and public
  '/login', '/register', '/forgot-password', '/reset-password', '/invite', '/impersonate', '/s/:code',
  // onboarding
  '/choose-shop', '/onboarding/shop', '/verify-phone', '/onboarding/theme', '/onboarding/products', '/onboarding/delivery',
  '/onboarding/payments', '/onboarding/live',
  // online store
  '/online-store', '/online-store/editor', '/online-store/themes', '/online-store/brand-style', '/online-store/pages',
  '/online-store/pages/:pageId', '/online-store/navigation', '/online-store/domains', '/online-store/domains/:domainId',
  '/online-store/seo', '/online-store/media', '/online-store/shop-settings',
  // catalog and inventory
  '/products', '/products/new', '/products/categories', '/products/import', '/products/:productId',
  '/inventory', '/inventory/purchase-orders', '/inventory/purchase-orders/new', '/inventory/purchase-orders/:id',
  '/inventory/purchase-orders/:id/edit', '/inventory/suppliers', '/inventory/warehouses', '/inventory/transfers',
  '/inventory/transfers/:id', '/inventory/counts', '/inventory/counts/:id',
  // customers, inbox, POS
  '/customers', '/customers/:customerId', '/inbox', '/inbox/saved-replies',
  '/pos', '/pos/history', '/pos/:sessionId', '/pos/:sessionId/close',
  // orders, returns, shipments
  '/orders', '/orders/new', '/orders/print', '/orders/fraud-guard', '/orders/fraud-guard/blocked', '/orders/fraud-guard/log',
  '/orders/:orderId', '/orders/:orderId/edit', '/returns', '/returns/:returnId', '/shipments', '/shipments/:shipmentId',
  // integrations
  '/integrations', '/integrations/developer', '/integrations/sms', '/integrations/meta-pixel', '/integrations/ga4',
  '/integrations/tiktok', '/integrations/gtm', '/integrations/meta-catalog', '/integrations/google-merchant',
  '/integrations/payments/nagad', '/integrations/claude', '/integrations/ai-photos', '/integrations/:provider',
  // marketing
  '/marketing', '/marketing/campaigns', '/marketing/campaigns/new', '/marketing/campaigns/:campaignId',
  '/marketing/campaigns/:campaignId/edit', '/marketing/automations', '/marketing/automations/runs',
  '/marketing/automations/checkout-recovery', '/marketing/automations/:automationId', '/marketing/coupons',
  '/marketing/coupons/new', '/marketing/coupons/:couponId',
  // reports, staff, account, settings, help
  '/reports', '/reports/sales', '/reports/profit', '/reports/delivery', '/reports/expenses',
  '/staff', '/staff/roles/new', '/staff/roles/:roleId', '/account',
  '/settings', '/settings/store', '/settings/plan', '/settings/shipping', '/settings/payments', '/settings/notifications',
  '/settings/invoices', '/settings/policies',
  '/help', '/help/categories/:slug', '/help/topics/:slug', '/help/articles/:slug', '/help/tickets', '/help/tickets/:ticketId',
  '/more',
];

/** Fixed value for a path no template matches (including the router's `*` page). */
export const CSP_OTHER_PAGE = 'other';

/**
 * Reduces a document path (or URL) to its template: query and fragment dropped, a trailing `/` ignored, each `:param`
 * segment matches one non-empty segment and is never echoed. A static segment outranks a param at the same position
 * (`/orders/new` before `/orders/:orderId`), as in the router.
 */
export function cspPageTemplate(pathOrUrl: string, templates: readonly string[] = MERCHANT_CSP_ROUTE_TEMPLATES): string {
  let path: string;
  try {
    path = new URL(pathOrUrl, 'http://spa.invalid').pathname;
  } catch {
    return CSP_OTHER_PAGE;
  }
  const segments = path.split('/').filter(Boolean);
  let best: { template: string; score: number[] } | null = null;
  for (const template of templates) {
    const parts = template.split('/').filter(Boolean);
    if (parts.length !== segments.length) continue;
    const score: number[] = [];
    let match = true;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.startsWith(':')) score.push(0);
      else if (part === segments[i]) score.push(1);
      else {
        match = false;
        break;
      }
    }
    if (match && (!best || outranks(score, best.score))) best = { template, score };
  }
  return best?.template ?? CSP_OTHER_PAGE;
}

/** Left-to-right: the first position where one is static and the other a param decides. */
function outranks(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}
