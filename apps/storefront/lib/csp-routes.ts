/**
 * Storefront route-template table for CSP report page normalisation (PHASE-9D P9D-5, §2.5). The API's storefront
 * intake must map document paths with this same table (seam SF → API); a test pins it against `app/**`.
 *
 * A template replaces every id, slug, code or token with a fixed placeholder, so no shopper token, order number or
 * search term survives. Query and fragment are always dropped. Anything that matches no row is `other` (the catch-all
 * 404 / Coming soon path included).
 */
export interface RouteTemplate {
  template: string;
  pattern: RegExp;
}

const SEG = '[^/]+';
const row = (template: string): RouteTemplate => ({
  template,
  pattern: new RegExp(
    `^${template
      .split('/')
      .map((s) => (/^\[[^\]]+\]$/.test(s) ? SEG : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('/')}/?$`,
  ),
});

export const STOREFRONT_ROUTE_TEMPLATES: readonly RouteTemplate[] = [
  '/',
  '/products/[slug]',
  '/c/[slug]',
  '/pages/[slug]',
  '/search',
  '/cart',
  '/checkout',
  '/checkout/payment-result',
  '/checkout/thank-you',
  '/track',
  '/discount/[code]',
  '/pay/result',
  '/pay/[token]',
  '/u/[code]',
  '/u/[code]/change',
  '/u/[code]/one-click',
  '/r/[code]',
  '/m/[code]',
  '/robots.txt',
  '/sitemap.xml',
  '/manifest.webmanifest',
].map(row);

export const OTHER_PAGE_TEMPLATE = 'other';

/** The template for a path or URL (query/fragment ignored), or `other`. */
export function pageTemplate(pathOrUrl: string): string {
  let path: string;
  try {
    path = new URL(pathOrUrl, 'http://x.invalid').pathname;
  } catch {
    return OTHER_PAGE_TEMPLATE;
  }
  if (path.length > 2000) return OTHER_PAGE_TEMPLATE;
  // Static rows first ("/pay/result" before "/pay/[token]") — the table order already does that.
  for (const r of STOREFRONT_ROUTE_TEMPLATES) if (r.pattern.test(path)) return r.template;
  return OTHER_PAGE_TEMPLATE;
}
