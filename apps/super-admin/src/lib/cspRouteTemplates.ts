/**
 * PHASE-9D §2.5 / P9D-5 (S391): the super-admin SPA's page-template table for CSP report grouping.
 *
 * A CSP report's document URL is reduced to one of these templates before anything is counted, so ids and tokens never
 * reach storage; anything that matches no template is `other`. The API keeps its own copy for `app=admin`
 * (`App\Domain\Security\Csp`); this list is the source it mirrors, and `csp.test.tsx` pins it to the router in
 * `App.tsx` (every route, nothing else). New screens (e.g. 9d-B Security) add their routes here.
 */
export const ADMIN_CSP_ROUTE_TEMPLATES: readonly string[] = [
  '/',
  '/login', '/accept-invite',
  '/merchants', '/merchants/:id',
  '/billing', '/revenue', '/domains', '/sender-ids',
  '/support', '/support/:id',
  '/help-articles', '/help-articles/new', '/help-articles/:id',
  '/integration-health', '/integration-health/incidents', '/integration-health/incidents/:id', '/integration-health/backups',
  '/impersonations', '/team', '/audit-log',
  '/settings', '/settings/sms',
  // PHASE-9D §7 (9d-B)
  '/security',
];

/** Fixed value for a path no template matches (including the router's `*` page). */
export const CSP_OTHER_PAGE = 'other';

/**
 * Reduces a document path (or URL) to its template: query and fragment dropped, a trailing `/` ignored, each `:param`
 * segment matches one non-empty segment and is never echoed. A static segment outranks a param at the same position
 * (`/orders/new` before `/orders/:orderId`), as in the router.
 */
export function cspPageTemplate(pathOrUrl: string, templates: readonly string[] = ADMIN_CSP_ROUTE_TEMPLATES): string {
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
