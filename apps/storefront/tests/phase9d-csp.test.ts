import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRACKING_SCRIPT_HOSTS } from '@storeplix/types';
import {
  ALL_PIXELS,
  HSTS_CUSTOM_DOMAIN,
  HSTS_PLATFORM,
  PERMISSIONS_POLICY,
  TRACKING_CONNECT_HOSTS,
  TRACKING_IMG_HOSTS,
  buildCspPolicy,
  cspHeaderPlan,
  cspMode,
  hstsValue,
  newNonce,
  reportSampleRate,
  requestIsSecure,
  sampleReport,
  sentryOrigin,
  sharedSecurityHeaders,
  type CspPolicyInput,
} from '@/lib/csp';
import { clearHostProfileCache, getHostProfile, pixelsFromConfigBody } from '@/lib/host-profile';

/** PHASE-9D §2.1, §2.4, §2.6 — `lib/csp.ts` and the host profile (S388, S392, S393). */

const base: CspPolicyInput = {
  nonce: 'AAAAAAAAAAAAAAAAAAAAAA==',
  pixels: [],
  dev: false,
  frameAncestors: "frame-ancestors 'none'",
  upgradeInsecure: true,
  report: false,
};

const directive = (policy: string, name: string): string[] => {
  const d = policy.split('; ').find((p) => p === name || p.startsWith(`${name} `));
  return d ? d.split(' ').slice(1) : [];
};

describe('nonce', () => {
  it('is 128-bit base64 and unique per call', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const n = newNonce();
      expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(atob(n)).toHaveLength(16);
      seen.add(n);
    }
    expect(seen.size).toBe(500);
  });
});

describe('buildCspPolicy', () => {
  it('production policy: exact shape, no unsafe-inline/eval or strict-dynamic in script-src', () => {
    const p = buildCspPolicy({ ...base, mediaOrigins: ['https://cdn.storeplix.com'], sentry: 'https://o1.ingest.sentry.io' });
    expect(p).toBe(
      "default-src 'self'; script-src 'self' 'nonce-AAAAAAAAAAAAAAAAAAAAAA=='; style-src 'self' 'nonce-AAAAAAAAAAAAAAAAAAAAAA=='; " +
        "style-src-attr 'unsafe-inline'; img-src 'self' data: blob: https://cdn.storeplix.com; font-src 'self' data:; " +
        "connect-src 'self' https://o1.ingest.sentry.io; media-src 'self' https://cdn.storeplix.com; frame-src 'none'; " +
        "worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; " +
        "frame-ancestors 'none'; upgrade-insecure-requests",
    );
    for (const bad of ["'unsafe-inline'", "'unsafe-eval'", "'strict-dynamic'"]) expect(directive(p, 'script-src')).not.toContain(bad);
    expect(directive(p, 'style-src')).not.toContain("'unsafe-inline'");
  });

  it('dev adds unsafe-eval to script-src and drops upgrade-insecure-requests', () => {
    const p = buildCspPolicy({ ...base, dev: true });
    expect(directive(p, 'script-src')).toContain("'unsafe-eval'");
    expect(directive(p, 'script-src')).not.toContain("'unsafe-inline'");
    expect(p).not.toContain('upgrade-insecure-requests');
  });

  it('no pixels: no tracking host anywhere', () => {
    const p = buildCspPolicy(base);
    for (const h of [...Object.values(TRACKING_SCRIPT_HOSTS).flat(), ...Object.values(TRACKING_IMG_HOSTS).flat(), ...Object.values(TRACKING_CONNECT_HOSTS).flat()]) {
      expect(p).not.toContain(h);
    }
  });

  it.each([
    ['meta_pixel', 'https://connect.facebook.net', 'https://www.facebook.com'],
    ['ga4', 'https://www.googletagmanager.com', 'https://*.google-analytics.com'],
    ['tiktok_pixel', 'https://analytics.tiktok.com', 'https://analytics.tiktok.com'],
  ] as const)('only %s hosts for a store with only that pixel', (pixel, script, img) => {
    const p = buildCspPolicy({ ...base, pixels: [pixel] });
    expect(directive(p, 'script-src')).toEqual(["'self'", `'nonce-${base.nonce}'`, script]);
    expect(directive(p, 'img-src')).toContain(img);
    for (const other of ALL_PIXELS.filter((x) => x !== pixel)) {
      for (const h of TRACKING_SCRIPT_HOSTS[other]) expect(p).not.toContain(h);
    }
  });

  it('union of all providers lists each host once', () => {
    const p = buildCspPolicy({ ...base, pixels: ALL_PIXELS });
    expect(directive(p, 'script-src')).toEqual([
      "'self'",
      `'nonce-${base.nonce}'`,
      'https://connect.facebook.net',
      'https://www.googletagmanager.com',
      'https://analytics.tiktok.com',
    ]);
    const connect = directive(p, 'connect-src');
    expect(new Set(connect).size).toBe(connect.length);
  });

  it('report directives only when sampled', () => {
    expect(buildCspPolicy(base)).not.toMatch(/report-(uri|to)/);
    expect(buildCspPolicy({ ...base, report: true })).toMatch(/; report-uri \/api\/csp-report; report-to csp$/);
  });

  it('pins the provider image/beacon host constants', () => {
    expect(TRACKING_IMG_HOSTS).toEqual({
      meta_pixel: ['https://www.facebook.com'],
      ga4: ['https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com'],
      tiktok_pixel: ['https://analytics.tiktok.com', 'https://analytics-sg.tiktok.com'],
    });
    expect(TRACKING_CONNECT_HOSTS).toEqual({
      meta_pixel: ['https://www.facebook.com', 'https://connect.facebook.net'],
      ga4: ['https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://*.googletagmanager.com'],
      tiktok_pixel: ['https://analytics.tiktok.com', 'https://analytics-sg.tiktok.com'],
    });
  });
});

describe('modes and header plan', () => {
  const plan = (mode: 'off' | 'report-only' | 'enforce', extra: Partial<Parameters<typeof cspHeaderPlan>[0]> = {}) =>
    cspHeaderPlan({ mode, nonce: base.nonce, pixels: [], dev: false, frameAncestors: "frame-ancestors 'none'", localHost: false, report: false, ...extra });

  it('parses CSP_MODE_STOREFRONT with report-only as the default', () => {
    expect(cspMode(undefined)).toBe('report-only');
    expect(cspMode('')).toBe('report-only');
    expect(cspMode('bogus')).toBe('report-only');
    expect(cspMode('ENFORCE')).toBe('enforce');
    expect(cspMode('off')).toBe('off');
  });

  it('off: only the enforced framing policy, no nonce for rendering', () => {
    const p = plan('off');
    expect(p.response).toEqual({ 'Content-Security-Policy': "frame-ancestors 'none'" });
    expect(p.request).toBeNull();
  });

  it('report-only: enforced frame-ancestors + full Report-Only policy (no upgrade, ignored there)', () => {
    const p = plan('report-only');
    // Enforced: framing + script-src-attr with the nonce (Next copies proxy response headers onto the render request
    // and reads the nonce from this header first; see reportOnlyEnforcedPolicy).
    expect(p.response['Content-Security-Policy']).toBe(`frame-ancestors 'none'; script-src-attr 'nonce-${base.nonce}'`);
    expect(p.response['Content-Security-Policy-Report-Only']).toContain(`script-src 'self' 'nonce-${base.nonce}'`);
    expect(p.response['Content-Security-Policy-Report-Only']).not.toContain('upgrade-insecure-requests');
    expect(p.request?.csp).toBe(p.response['Content-Security-Policy-Report-Only']);
    expect(p.request?.nonce).toBe(base.nonce);
  });

  it('enforce: one full policy incl. frame-ancestors and upgrade-insecure-requests (not on local hosts)', () => {
    const p = plan('enforce');
    expect(p.response['Content-Security-Policy-Report-Only']).toBeUndefined();
    expect(p.response['Content-Security-Policy']).toContain("frame-ancestors 'none'; upgrade-insecure-requests");
    expect(plan('enforce', { localHost: true }).response['Content-Security-Policy']).not.toContain('upgrade-insecure-requests');
  });

  it('Reporting-Endpoints only on sampled responses', () => {
    expect(plan('enforce').response['Reporting-Endpoints']).toBeUndefined();
    expect(plan('report-only', { report: true }).response['Reporting-Endpoints']).toBe('csp="/api/csp-report"');
  });

  it('sample rate: default 0.1, clamped, invalid → default; sampling uses the rate', () => {
    expect(reportSampleRate(undefined)).toBe(0.1);
    expect(reportSampleRate('0.5')).toBe(0.5);
    expect(reportSampleRate('7')).toBe(1);
    expect(reportSampleRate('-1')).toBe(0);
    expect(reportSampleRate('abc')).toBe(0.1);
    expect(sampleReport(0, () => 0)).toBe(false);
    expect(sampleReport(1, () => 0.999)).toBe(true);
    expect(sampleReport(0.1, () => 0.05)).toBe(true);
    expect(sampleReport(0.1, () => 0.1)).toBe(false);
    let i = 0;
    const seq = () => (i++ % 100) / 100;
    const hits = Array.from({ length: 1000 }, () => sampleReport(0.1, seq)).filter(Boolean).length;
    expect(hits).toBe(100);
  });

  it('sentry origin from the browser DSN only', () => {
    expect(sentryOrigin('https://abc@o12.ingest.sentry.io/34')).toBe('https://o12.ingest.sentry.io');
    expect(sentryOrigin('')).toBeNull();
    expect(sentryOrigin('javascript:alert(1)')).toBeNull();
  });
});

describe('shared headers and HSTS', () => {
  it('sets the §2.4 set and keeps a stricter Referrer-Policy', () => {
    const h = new Headers({ 'Referrer-Policy': 'no-referrer', 'X-Powered-By': 'Next.js', 'X-XSS-Protection': '1' });
    sharedSecurityHeaders(h);
    expect(h.get('Referrer-Policy')).toBe('no-referrer');
    expect(h.get('X-Content-Type-Options')).toBe('nosniff');
    expect(h.get('Permissions-Policy')).toBe(PERMISSIONS_POLICY);
    expect(h.get('Cross-Origin-Opener-Policy')).toBe('same-origin-allow-popups');
    expect(h.has('X-Powered-By')).toBe(false);
    expect(h.has('X-XSS-Protection')).toBe(false);
    const d = new Headers();
    sharedSecurityHeaders(d);
    expect(d.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  const hsts = (host: string, over: Partial<Parameters<typeof hstsValue>[0]> = {}) =>
    hstsValue({ host, enabled: true, secure: true, platformDomain: 'storeplix.com', localHost: false, ...over });

  it('platform vs custom vs local vs disabled vs http', () => {
    expect(hsts('demo.storeplix.com')).toBe(HSTS_PLATFORM);
    expect(HSTS_PLATFORM).toBe('max-age=31536000; includeSubDomains');
    expect(hsts('shop.example.com')).toBe(HSTS_CUSTOM_DOMAIN);
    expect(HSTS_CUSTOM_DOMAIN).toBe('max-age=7776000');
    expect(hsts('evilstoreplix.com')).toBe(HSTS_CUSTOM_DOMAIN);
    expect(hsts('demo.localhost', { localHost: true })).toBeNull();
    expect(hsts('demo.storeplix.com', { enabled: false })).toBeNull();
    expect(hsts('demo.storeplix.com', { secure: false })).toBeNull();
  });

  it('X-Forwarded-Proto counts only behind a trusted proxy', () => {
    const h = new Headers({ 'x-forwarded-proto': 'https' });
    expect(requestIsSecure(h, 'http:', true)).toBe(true);
    expect(requestIsSecure(h, 'http:', false)).toBe(false);
    expect(requestIsSecure(new Headers({ 'x-forwarded-proto': 'http' }), 'https:', true)).toBe(false);
    expect(requestIsSecure(new Headers(), 'https:', false)).toBe(true);
  });
});

describe('host profile (tracking providers)', () => {
  const fetchMock = vi.fn();
  beforeEach(() => clearHostProfileCache());
  afterEach(() => fetchMock.mockReset());
  const cfg = (status: string, tracking: unknown) => ({ data: { store: { status }, tracking } });

  it('pixels only for an active store with valid IDs', () => {
    expect(pixelsFromConfigBody(cfg('active', { meta_pixel_id: '123456789012345', ga4_measurement_id: 'G-ABC123XYZ9', tiktok_pixel_id: null }))).toEqual(['meta_pixel', 'ga4']);
    expect(pixelsFromConfigBody(cfg('active', { meta_pixel_id: '<script>', ga4_measurement_id: null }))).toEqual([]);
    expect(pixelsFromConfigBody(cfg('draft', { meta_pixel_id: '123456789012345' }))).toEqual([]);
    expect(pixelsFromConfigBody(cfg('active', null))).toEqual([]);
    expect(pixelsFromConfigBody({ data: { availability: 'suspended' } })).toEqual([]);
    expect(pixelsFromConfigBody('junk')).toEqual([]);
  });

  it('caches answers for 15 s, never caches failures', async () => {
    let t = 1000;
    fetchMock.mockResolvedValueOnce(Response.json(cfg('active', { tiktok_pixel_id: 'CABCDEFGHIJ123456789' })));
    const opts = { fetch: fetchMock, apiKey: 'k', now: () => t };
    const first = await getHostProfile('a.localhost', opts);
    expect(first).toEqual({ suspended: false, pixels: ['tiktok_pixel'] });
    expect(await getHostProfile('a.localhost', opts)).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    t += 15_001;
    fetchMock.mockResolvedValueOnce(new Response('x', { status: 503 }));
    expect(await getHostProfile('a.localhost', opts)).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect(await getHostProfile('a.localhost', opts)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await getHostProfile('a.localhost', { ...opts, apiKey: '' })).toBeNull();
  });
});
