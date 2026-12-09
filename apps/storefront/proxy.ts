import { NextResponse, type NextRequest } from 'next/server';
import { STOREFRONT_HOST_HEADER, isTrustedProxy, resolveRequestHost } from './lib/host';
import {
  EMBED_COOKIE,
  EMBED_PARAM,
  PREVIEW_COOKIE,
  PREVIEW_MAX_AGE,
  PREVIEW_PARAM,
  sanitizePreviewToken,
} from './lib/preview-token';
import { parseEditorOrigins } from './lib/editor-origins';
import { isLocalDevHost } from './lib/seo';
import { STOREFRONT_PATH_HEADER, redirectablePath } from './lib/primary-host';
import { needsSuspensionCheck } from './lib/suspension';
import { getHostProfile } from './lib/host-profile';
import {
  ALL_PIXELS,
  NONCE_HEADER,
  cspEnvInput,
  cspHeaderPlan,
  hstsEnabled,
  hstsValue,
  newNonce,
  platformDomain,
  requestIsSecure,
  sampleReport,
  sharedSecurityHeaders,
  type CspHeaderPlan,
} from './lib/csp';
import type { BrowserPixel } from './lib/tracking-ids';
import { UNAVAILABLE_HEADERS, UNAVAILABLE_STATUS, unavailableHtml } from './lib/unavailable';
import { TEST_MODE_COOKIE, TEST_MODE_MAX_AGE, TEST_MODE_PARAM, sanitizeTestToken } from './lib/tracking-context';
import { REQUEST_ID_HEADER, REQUEST_ID_HEADER_KEY, requestIdFrom } from './lib/request-id';

/** PHASE-9A §4.4: liveness, answered without host resolution, suspension lookup or any API call. */
export const HEALTH_PATH = '/api/health';

/**
 * Tenant resolution edge: normalize the request host, reject malformed hosts with 400, and hand
 * the normalized host to server components via a request header. Any client-supplied value of
 * that header is overwritten here, and X-Forwarded-Host is ignored unless TRUSTED_PROXY is set.
 *
 * Merchant preview (contract D2 + Phase 3 §5.3): `?preview=<token>` becomes an httpOnly
 * `sp_preview` cookie and the visitor is redirected to the same URL without the param, so the token
 * doesn't linger in the address bar, history or Referer headers. `&embed=1` (dashboard editor
 * iframe) sets the cookie `SameSite=None; Secure; Partitioned` plus `sp_embed=1`.
 *
 * Primary-domain redirects (PHASE-6-CONTRACT §7): the path + query of a GET/HEAD page request goes
 * to server components in STOREFRONT_PATH_HEADER so they can rebuild the URL on the primary host.
 * The header is always overwritten or deleted here; POSTs (Server Actions) and `/api/*` never get it.
 *
 * Framing: only responses to a request carrying `sp_preview` may be framed, and only by the exact
 * STOREFRONT_EDITOR_ORIGINS; everything else sends `frame-ancestors 'none'` + `X-Frame-Options: DENY`.
 *
 * Suspended shops (PHASE-8-1-CONTRACT P8-12, §7.3): every page GET/HEAD of a suspended shop's host (platform or
 * custom) is answered here with the bare "temporarily unavailable" page, HTTP 503, `Retry-After: 86400`,
 * `Cache-Control: no-store`, `noindex`. Only the proxy can set that status; see lib/suspension.ts.
 *
 * Request id (PHASE-9A P9A-4): a valid inbound `X-Request-Id` is kept, anything else replaced by a fresh ULID; the id
 * goes to server components as a request header (client-supplied values are always overwritten by the checked one)
 * and back on every response this proxy produces (pages, 400, redirects, 503).
 *
 * Security headers (PHASE-9D §2.1, §2.4, §2.6): every page response (incl. 400 and 503) gets a per-request nonce CSP
 * from `lib/csp.ts` — the nonce goes to rendering in the request's `Content-Security-Policy` header (Next puts it on
 * its own inline scripts) and in `x-nonce`; client-supplied values of both are always replaced or removed. The
 * tracking hosts come from the cached host profile (the same lookup as suspension); on lookup failure the union of
 * all providers is allowed for that response. Every response gets the shared header set and, on HTTPS outside local
 * dev with `HSTS_ENABLED`, HSTS (platform hosts 1 year + includeSubDomains, custom domains 90 days).
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const requestId = requestIdFrom(request.headers);
  if (request.nextUrl.pathname === HEALTH_PATH) return healthPassThrough(request, requestId);
  const host = resolveRequestHost(request.headers, { trustedProxy: isTrustedProxy() });
  const profile = host && needsSuspensionCheck(request.method, request.nextUrl.pathname) ? await getHostProfile(host) : null;
  if (host && profile?.suspended) {
    const res = unavailableProxyResponse(request.method, pagePlan(host, false, []));
    res.headers.set(REQUEST_ID_HEADER, requestId);
    finishHeaders(res, request, host);
    return res;
  }
  // No profile (lookup failed, no key, or not a page request): allow every provider's hosts for this response.
  return routeRequest(request, requestId, profile ? profile.pixels : ALL_PIXELS);
}

/** `/api/health`: no tenant handling at all, only the request id (exported for tests). */
export function healthPassThrough(request: NextRequest, requestId: string = requestIdFrom(request.headers)): NextResponse {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(REQUEST_ID_HEADER_KEY, requestId);
  stripCspRequestHeaders(requestHeaders);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set(REQUEST_ID_HEADER, requestId);
  sharedSecurityHeaders(res.headers);
  return res;
}

/** The 503 "temporarily unavailable" answer for a suspended shop (exported for tests). */
export function unavailableProxyResponse(method: string, plan: CspHeaderPlan | null = null): NextResponse {
  const html = unavailableHtml(plan?.request?.nonce);
  const res = new NextResponse(method === 'HEAD' ? null : html, { status: UNAVAILABLE_STATUS, headers: UNAVAILABLE_HEADERS });
  setFramingHeaders(res, false);
  if (plan) applyPlan(res, plan);
  return res;
}

/**
 * Everything the proxy does for a shop that is not suspended (synchronous; exported for tests). `pixels` = the
 * store's active browser pixels from the host profile; default: all providers (profile unknown).
 */
export function routeRequest(
  request: NextRequest,
  requestId: string = requestIdFrom(request.headers),
  pixels: readonly BrowserPixel[] = ALL_PIXELS,
): NextResponse {
  const host = resolveRequestHost(request.headers, { trustedProxy: isTrustedProxy() });
  const res = routeShopRequest(request, requestId, host, pixels);
  res.headers.set(REQUEST_ID_HEADER, requestId);
  finishHeaders(res, request, host);
  return res;
}

/** The page CSP plan for one response (fresh nonce, sampled report directives). Exported for tests. */
export function pagePlan(host: string | null, previewCookie: boolean, pixels: readonly BrowserPixel[]): CspHeaderPlan {
  const env = cspEnvInput();
  return cspHeaderPlan({
    mode: env.mode,
    nonce: newNonce(),
    pixels,
    dev: env.dev,
    frameAncestors: framingPolicy(previewCookie),
    localHost: host === null || isLocalDevHost(host),
    report: sampleReport(env.sampleRate),
    mediaOrigins: env.mediaOrigins,
    sentry: env.sentry,
  });
}

/** Pages get the CSP; the storefront's own JSON/route API (`/api/*`) keeps only the framing policy. */
function wantsPageCsp(pathname: string): boolean {
  return !/^\/api(?:\/|$)/.test(pathname);
}

/** A client may not choose the nonce or the policy the renderer sees. */
function stripCspRequestHeaders(headers: Headers) {
  headers.delete('content-security-policy');
  headers.delete('content-security-policy-report-only');
  headers.delete(NONCE_HEADER);
}

function applyPlan(res: NextResponse, plan: CspHeaderPlan) {
  for (const [k, v] of Object.entries(plan.response)) res.headers.set(k, v);
}

/** Shared headers (§2.4) + HSTS (§2.6) on every response the proxy produces. */
function finishHeaders(res: NextResponse, request: NextRequest, host: string | null) {
  sharedSecurityHeaders(res.headers);
  const hsts = host
    ? hstsValue({
        host,
        enabled: hstsEnabled(),
        secure: requestIsSecure(request.headers, request.nextUrl.protocol, isTrustedProxy()),
        platformDomain: platformDomain(),
        localHost: isLocalDevHost(host),
      })
    : null;
  if (hsts) res.headers.set('Strict-Transport-Security', hsts);
}

function routeShopRequest(request: NextRequest, requestId: string, host: string | null, pixels: readonly BrowserPixel[]): NextResponse {
  if (!host) {
    const res = new NextResponse('Bad Request: invalid host', {
      status: 400,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
    setFramingHeaders(res, false);
    applyPlan(res, pagePlan(null, false, []));
    return res;
  }

  if (request.nextUrl.searchParams.has(PREVIEW_PARAM) && (request.method === 'GET' || request.method === 'HEAD')) {
    return previewRedirect(request, host);
  }
  if (request.nextUrl.searchParams.has(TEST_MODE_PARAM) && (request.method === 'GET' || request.method === 'HEAD')) {
    return trackingTestRedirect(request, host);
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(STOREFRONT_HOST_HEADER, host);
  requestHeaders.set(REQUEST_ID_HEADER_KEY, requestId);
  const path = redirectablePath(request.method, request.nextUrl.pathname, request.nextUrl.search);
  if (path !== null) requestHeaders.set(STOREFRONT_PATH_HEADER, path);
  else requestHeaders.delete(STOREFRONT_PATH_HEADER);
  const previewCookie = sanitizePreviewToken(request.cookies.get(PREVIEW_COOKIE)?.value) !== null;
  stripCspRequestHeaders(requestHeaders);
  const plan = wantsPageCsp(request.nextUrl.pathname) ? pagePlan(host, previewCookie, pixels) : null;
  if (plan?.request) {
    requestHeaders.set('content-security-policy', plan.request.csp);
    requestHeaders.set(NONCE_HEADER, plan.request.nonce);
  }
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  setFramingHeaders(res, previewCookie);
  if (plan) applyPlan(res, plan);
  if (isPrivateCommercePath(request.nextUrl.pathname)) res.headers.set('Cache-Control', 'private, no-store');
  // Payment-link pages carry the link token in the path: never send it as a Referer (gateway, CDN).
  if (/^\/(?:pay|u|r|m)(?:\/|$)/.test(request.nextUrl.pathname)) res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}

/**
 * Cart, checkout (incl. payment-result), thank-you, tracking, discount links (PHASE-5-CONTRACT §5)
 * payment-link pages (PHASE-5B-CONTRACT §11), the unsubscribe page `/u/{code}` (PHASE-8-5 §8.6) and the cart-restore
 * link `/r/{code}` (PHASE-8-6 §10.6) and the Inbox magic link `/m/{code}` (PHASE-8-8E §9.3) are per shopper.
 */
export function isPrivateCommercePath(pathname: string): boolean {
  return /^\/(?:cart|checkout|track|discount|pay|u|r|m)(?:\/|$)/.test(pathname);
}

/** `frame-ancestors` for this response (exported for tests). */
export function framingPolicy(previewCookie: boolean, origins: string[] = parseEditorOrigins()): string {
  if (!previewCookie || origins.length === 0) return "frame-ancestors 'none'";
  return `frame-ancestors 'self' ${origins.join(' ')}`;
}

function setFramingHeaders(res: NextResponse, previewCookie: boolean) {
  const policy = framingPolicy(previewCookie);
  res.headers.set('Content-Security-Policy', policy);
  if (policy === "frame-ancestors 'none'") res.headers.set('X-Frame-Options', 'DENY');
  else res.headers.delete('X-Frame-Options');
}

function previewRedirect(request: NextRequest, host: string) {
  const token = sanitizePreviewToken(request.nextUrl.searchParams.get(PREVIEW_PARAM));
  const embed = request.nextUrl.searchParams.get(EMBED_PARAM) === '1';
  // Same URL (Next builds nextUrl from the request's Host) minus the token and embed params.
  const target = request.nextUrl.clone();
  target.searchParams.delete(PREVIEW_PARAM);
  target.searchParams.delete(EMBED_PARAM);

  const res = NextResponse.redirect(target, 307);
  res.headers.set('Cache-Control', 'private, no-store');
  // Embedded: keep the editor's *origin* as the document referrer so the PreviewBridge can address
  // it (the token URL itself is never a referrer). Otherwise send no referrer at all.
  res.headers.set('Referrer-Policy', token && embed ? 'strict-origin' : 'no-referrer');

  if (token && embed) {
    // Cross-site iframe: SameSite=None requires Secure; browsers accept Secure on http://*.localhost.
    const opts = { httpOnly: true, secure: true, sameSite: 'none' as const, partitioned: true, path: '/', maxAge: PREVIEW_MAX_AGE };
    res.cookies.set(PREVIEW_COOKIE, token, opts);
    res.cookies.set(EMBED_COOKIE, '1', opts);
    setFramingHeaders(res, true);
  } else if (token) {
    res.cookies.set(PREVIEW_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' && !isLocalDevHost(host),
      sameSite: 'lax',
      path: '/',
      maxAge: PREVIEW_MAX_AGE,
    });
    if (request.cookies.has(EMBED_COOKIE)) res.cookies.delete(EMBED_COOKIE);
    setFramingHeaders(res, false);
  } else {
    // `?preview=` with an empty/garbage value ends the preview session.
    if (request.cookies.has(PREVIEW_COOKIE)) res.cookies.delete(PREVIEW_COOKIE);
    if (request.cookies.has(EMBED_COOKIE)) res.cookies.delete(EMBED_COOKIE);
    setFramingHeaders(res, false);
  }
  return res;
}

/**
 * Tracking test mode (PHASE-8-9D §5.8, §6.3): `?sp_test=<signed token>` from the merchant's "Open shop in test mode"
 * becomes the httpOnly `sp_track_test` cookie (30 min) and the visitor is redirected without the param, with no
 * Referer. The beacon route forwards it as `context.test_token`; the API verifies the signature. Garbage or empty
 * ends test mode.
 */
function trackingTestRedirect(request: NextRequest, host: string) {
  const token = sanitizeTestToken(request.nextUrl.searchParams.get(TEST_MODE_PARAM));
  const target = request.nextUrl.clone();
  target.searchParams.delete(TEST_MODE_PARAM);
  const res = NextResponse.redirect(target, 307);
  res.headers.set('Cache-Control', 'private, no-store');
  res.headers.set('Referrer-Policy', 'no-referrer');
  setFramingHeaders(res, false);
  if (token) {
    res.cookies.set(TEST_MODE_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' && !isLocalDevHost(host),
      sameSite: 'lax',
      path: '/',
      maxAge: TEST_MODE_MAX_AGE,
    });
  } else if (request.cookies.has(TEST_MODE_COOKIE)) {
    res.cookies.delete(TEST_MODE_COOKIE);
  }
  return res;
}

export const config = {
  // Everything except build assets and our own static theme files. robots.txt, sitemap.xml and
  // /api/* must stay covered so they are always tenant-scoped.
  matcher: ['/((?!_next/static|_next/image|themes/).*)'],
};
