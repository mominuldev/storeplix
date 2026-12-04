import { TRACKING_SCRIPT_HOSTS, type CspMode } from '@storeplix/types';
import { parseMediaOrigins } from './media';
import type { BrowserPixel } from './tracking-ids';

/**
 * Storefront Content-Security-Policy and shared security headers (PHASE-9D §2.1, §2.4, §2.6; STOREFRONT-ENGINE §5.2;
 * SECURITY T51 S388, S392, S393). Pure and runtime-neutral: `proxy.ts` calls it per request, tests call it directly.
 *
 * - A fresh 128-bit nonce per response. Next reads it from the request's CSP header and puts it on its own inline
 *   scripts/styles; first-party code reads it from `x-nonce` (`headers()`).
 * - `script-src 'self' 'nonce-…'` plus only the tracking hosts of the store's active pixels. Never `'unsafe-inline'`
 *   or `'strict-dynamic'`; `'unsafe-eval'` only in development (React dev tooling).
 * - Mode from `CSP_MODE_STOREFRONT` (`off` | `report-only` | `enforce`, default `report-only`). The framing policy
 *   (`frame-ancestors`) is enforced in every mode.
 * - Report directives only on a sample of responses (`CSP_REPORT_SAMPLE_RATE`, default 0.1) to `/api/csp-report`.
 */

export const CSP_REPORT_PATH = '/api/csp-report';
export const CSP_REPORT_GROUP = 'csp';
export const NONCE_HEADER = 'x-nonce';
export const DEFAULT_STOREFRONT_CSP_MODE: CspMode = 'report-only';
export const DEFAULT_REPORT_SAMPLE_RATE = 0.1;

/** Image/beacon hosts per provider (`{Ti}`), pinned by a test. Vendor endpoints only, no wildcard TLDs. */
export const TRACKING_IMG_HOSTS: Readonly<Record<BrowserPixel, readonly string[]>> = {
  meta_pixel: ['https://www.facebook.com'],
  ga4: ['https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com'],
  tiktok_pixel: ['https://analytics.tiktok.com', 'https://analytics-sg.tiktok.com'],
};

/** fetch/sendBeacon hosts per provider (`{Tc}`), pinned by a test. */
export const TRACKING_CONNECT_HOSTS: Readonly<Record<BrowserPixel, readonly string[]>> = {
  meta_pixel: ['https://www.facebook.com', 'https://connect.facebook.net'],
  ga4: ['https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com'],
  tiktok_pixel: ['https://analytics.tiktok.com', 'https://analytics-sg.tiktok.com'],
};

export const ALL_PIXELS: readonly BrowserPixel[] = ['meta_pixel', 'ga4', 'tiktok_pixel'];

/** PHASE-9D §2.4 deny-list (storefront: nothing needs camera, payment, … — gateways run on their own pages). */
export const PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), browsing-topics=()';

export const HSTS_PLATFORM = 'max-age=31536000; includeSubDomains';
export const HSTS_CUSTOM_DOMAIN = 'max-age=7776000';

/** `CSP_MODE_STOREFRONT`; anything unknown falls back to the default (report-only). */
export function cspMode(value: string | undefined = process.env.CSP_MODE_STOREFRONT): CspMode {
  const v = value?.trim().toLowerCase();
  return v === 'off' || v === 'report-only' || v === 'enforce' ? v : DEFAULT_STOREFRONT_CSP_MODE;
}

/** `CSP_REPORT_SAMPLE_RATE` in [0, 1]; invalid → default 0.1. */
export function reportSampleRate(value: string | undefined = process.env.CSP_REPORT_SAMPLE_RATE): number {
  if (value === undefined || value.trim() === '') return DEFAULT_REPORT_SAMPLE_RATE;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_REPORT_SAMPLE_RATE;
  return Math.min(1, Math.max(0, n));
}

/** Should this response carry report directives? `random` is injectable for tests. */
export function sampleReport(rate: number, random: () => number = Math.random): boolean {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return random() < rate;
}

/** 128-bit random nonce, base64 (`crypto.getRandomValues`). */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Origin of the browser Sentry DSN (`NEXT_PUBLIC_SENTRY_DSN`), or null when unset/invalid. */
export function sentryOrigin(dsn: string | undefined = process.env.NEXT_PUBLIC_SENTRY_DSN): string | null {
  const v = dsn?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

export interface CspPolicyInput {
  nonce: string;
  /** The store's active browser pixels (union of all three when the profile lookup failed). */
  pixels: readonly BrowserPixel[];
  /** NODE_ENV !== 'production': adds `'unsafe-eval'`, drops `upgrade-insecure-requests`. */
  dev: boolean;
  /** `frame-ancestors …` directive from the proxy's framing policy. */
  frameAncestors: string;
  /** Add `upgrade-insecure-requests` (never in dev, for local hosts or in a report-only header, where it is ignored). */
  upgradeInsecure: boolean;
  /** Add `report-uri` / `report-to` (sampled responses only). */
  report: boolean;
  mediaOrigins?: readonly string[];
  sentry?: string | null;
}

const uniq = (list: readonly string[]): string[] => [...new Set(list)];

function hostsFor(map: Readonly<Record<BrowserPixel, readonly string[]>>, pixels: readonly BrowserPixel[]): string[] {
  return uniq(ALL_PIXELS.filter((p) => pixels.includes(p)).flatMap((p) => map[p]));
}

/** The full storefront policy (PHASE-9D §2.1). */
export function buildCspPolicy(input: CspPolicyInput): string {
  const nonce = `'nonce-${input.nonce}'`;
  const media = uniq(input.mediaOrigins ?? []);
  const scripts = hostsFor(TRACKING_SCRIPT_HOSTS, input.pixels);
  const images = hostsFor(TRACKING_IMG_HOSTS, input.pixels);
  const connect = hostsFor(TRACKING_CONNECT_HOSTS, input.pixels);
  const directives: string[][] = [
    ['default-src', "'self'"],
    ['script-src', "'self'", nonce, ...scripts, ...(input.dev ? ["'unsafe-eval'"] : [])],
    ['style-src', "'self'", nonce],
    ['style-src-attr', "'unsafe-inline'"],
    ['img-src', "'self'", 'data:', 'blob:', ...media, ...images],
    ['font-src', "'self'", 'data:'],
    ['connect-src', "'self'", ...(input.sentry ? [input.sentry] : []), ...connect],
    ['media-src', "'self'", ...media],
    // No theme embeds a frame (verified over themes/**), and no checkout form posts off-site (gateways are reached by
    // a location change after a Server Action, which form-action doesn't govern).
    ['frame-src', "'none'"],
    ['worker-src', "'self'", 'blob:'],
    ['manifest-src', "'self'"],
    ['object-src', "'none'"],
    ['base-uri', "'self'"],
    ['form-action', "'self'"],
  ];
  const parts = directives.map((d) => uniq(d).join(' '));
  parts.push(input.frameAncestors);
  if (input.upgradeInsecure && !input.dev) parts.push('upgrade-insecure-requests');
  if (input.report) parts.push(`report-uri ${CSP_REPORT_PATH}`, `report-to ${CSP_REPORT_GROUP}`);
  return parts.join('; ');
}

/** Response + request headers for one page response. */
export interface CspHeaderPlan {
  /** Response headers to set (always includes the enforced `Content-Security-Policy`). */
  response: Record<string, string>;
  /** Request headers for rendering (Next reads the nonce from the CSP request header); null in `off` mode. */
  request: { csp: string; nonce: string } | null;
}

export interface CspPlanInput {
  mode: CspMode;
  nonce: string;
  pixels: readonly BrowserPixel[];
  dev: boolean;
  frameAncestors: string;
  localHost: boolean;
  report: boolean;
  mediaOrigins?: readonly string[];
  sentry?: string | null;
}

/**
 * Header plan per mode:
 * - `off`: only the enforced framing policy (as before 9d).
 * - `report-only`: enforced `Content-Security-Policy: frame-ancestors …` + `Content-Security-Policy-Report-Only: <full>`.
 * - `enforce`: one `Content-Security-Policy: <full>` (it contains the framing policy).
 * `Reporting-Endpoints` is added whenever the policy carries report directives.
 */
export function cspHeaderPlan(input: CspPlanInput): CspHeaderPlan {
  if (input.mode === 'off') return { response: { 'Content-Security-Policy': input.frameAncestors }, request: null };
  const policy = buildCspPolicy({
    nonce: input.nonce,
    pixels: input.pixels,
    dev: input.dev,
    frameAncestors: input.frameAncestors,
    upgradeInsecure: input.mode === 'enforce' && !input.localHost,
    report: input.report,
    mediaOrigins: input.mediaOrigins,
    sentry: input.sentry,
  });
  const response: Record<string, string> =
    input.mode === 'enforce'
      ? { 'Content-Security-Policy': policy }
      : { 'Content-Security-Policy': reportOnlyEnforcedPolicy(input.frameAncestors, input.nonce), 'Content-Security-Policy-Report-Only': policy };
  if (input.report) response['Reporting-Endpoints'] = `${CSP_REPORT_GROUP}="${CSP_REPORT_PATH}"`;
  return { response, request: { csp: policy, nonce: input.nonce } };
}

/**
 * The enforced header in report-only mode: the framing policy plus `script-src-attr 'nonce-…'`.
 *
 * Why the extra directive: Next copies every proxy *response* header onto the request it renders
 * (`resolve-routes.js`), so the enforced `Content-Security-Policy` replaces the one we set on the request, and Next
 * reads the nonce from `content-security-policy` before `-report-only`. Without a nonce in the enforced header, Next
 * would render its inline scripts without one. `script-src-attr` is the narrowest directive Next's parser accepts
 * (`startsWith('script-src')`): it governs only inline event-handler attributes (`onclick="…"`), which a nonce can
 * never allow, so its only enforced effect is "no inline event handlers" — React, Next, our code and the official
 * tracking loaders use none. Script elements, styles, images and connections stay report-only.
 */
export function reportOnlyEnforcedPolicy(frameAncestors: string, nonce: string): string {
  return `${frameAncestors}; script-src-attr 'nonce-${nonce}'`;
}

/** Env-derived parts of the plan (read per request so a restart with new env needs no rebuild). */
export function cspEnvInput(): Pick<CspPlanInput, 'mode' | 'dev' | 'mediaOrigins' | 'sentry'> & { sampleRate: number } {
  return {
    mode: cspMode(),
    dev: process.env.NODE_ENV !== 'production',
    mediaOrigins: parseMediaOrigins().map((o) => o.origin),
    sentry: sentryOrigin(),
    sampleRate: reportSampleRate(),
  };
}

/** Shared headers (§2.4) for every storefront response. `Referrer-Policy` is only a default: token paths keep theirs. */
export function sharedSecurityHeaders(headers: Headers): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  if (!headers.has('Referrer-Policy')) headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', PERMISSIONS_POLICY);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  headers.delete('X-XSS-Protection');
  headers.delete('X-Powered-By');
}

export interface HstsInput {
  host: string;
  /** `HSTS_ENABLED` */
  enabled: boolean;
  /** The client connection was HTTPS (forwarded proto from a trusted proxy, else the request URL). */
  secure: boolean;
  /** `PLATFORM_DOMAIN`, e.g. `storeplix.com`. */
  platformDomain: string | null;
  localHost: boolean;
}

/** §2.6: platform shop hosts 1 year + includeSubDomains, custom domains 90 days; never locally or over http. */
export function hstsValue(input: HstsInput): string | null {
  if (!input.enabled || !input.secure || input.localHost) return null;
  const pd = input.platformDomain?.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (pd && (input.host === pd || input.host.endsWith(`.${pd}`))) return HSTS_PLATFORM;
  return HSTS_CUSTOM_DOMAIN;
}

export function hstsEnabled(value: string | undefined = process.env.HSTS_ENABLED): boolean {
  return value === 'true' || value === '1';
}

export function platformDomain(value: string | undefined = process.env.PLATFORM_DOMAIN): string | null {
  return value?.trim() ? value.trim() : null;
}

/** Was the client connection HTTPS? `X-Forwarded-Proto` only counts behind a trusted proxy. */
export function requestIsSecure(headers: { get(name: string): string | null }, urlProtocol: string, trustedProxy: boolean): boolean {
  if (trustedProxy) {
    const fwd = headers.get('x-forwarded-proto');
    if (fwd) return fwd.split(',')[0]!.trim().toLowerCase() === 'https';
  }
  return urlProtocol === 'https:';
}
