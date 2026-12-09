import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy, routeRequest } from '@/proxy';
import { clearHostProfileCache } from '@/lib/host-profile';
import { PERMISSIONS_POLICY } from '@/lib/csp';
import { getScriptNonceFromHeaders } from 'next/dist/server/app-render/get-script-nonce-from-header';

/** PHASE-9D §2.1, §2.4, §2.6: proxy header output (S388, S390, S392, S393). */

const req = (url: string, headers: Record<string, string> = {}, method = 'GET') => new NextRequest(url, { headers: { host: new URL(url).host, ...headers }, method });
const fwd = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);
const policyOf = (res: Response) => res.headers.get('content-security-policy-report-only') ?? res.headers.get('content-security-policy') ?? '';
const nonceOf = (policy: string) => /'nonce-([^']+)'/.exec(policy)?.[1];

describe('proxy security headers', () => {
  beforeEach(() => {
    clearHostProfileCache();
    vi.stubEnv('CSP_REPORT_SAMPLE_RATE', '0');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('report-only (default): enforced frame-ancestors + report-only policy; nonce reaches rendering', () => {
    const res = routeRequest(req('http://demo.localhost/products/shirt'));
    const enforced = res.headers.get('content-security-policy')!;
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const ro = res.headers.get('content-security-policy-report-only')!;
    expect(ro).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/]{22}=='/);
    const nonce = nonceOf(ro)!;
    expect(fwd(res, 'x-nonce')).toBe(nonce);
    expect(fwd(res, 'content-security-policy')).toBe(ro);
    // Next copies response headers onto the render request and reads `content-security-policy` first: the enforced
    // header must carry the same nonce, and only in script-src-attr (inline handlers), nothing else enforced.
    expect(enforced).toBe(`frame-ancestors 'none'; script-src-attr 'nonce-${nonce}'`);
    expect(res.headers.get('reporting-endpoints')).toBeNull();
  });

  it.each(['report-only', 'enforce'])('%s: Next finds the nonce after copying proxy response headers onto the request', (mode) => {
    vi.stubEnv('CSP_MODE_STOREFRONT', mode);
    const res = routeRequest(req('http://demo.localhost/'));
    // resolve-routes: request = overridden request headers, then every middleware response header on top.
    const renderHeaders: Record<string, string> = {};
    for (const [k, v] of res.headers) if (k.startsWith('x-middleware-request-')) renderHeaders[k.slice('x-middleware-request-'.length)] = v;
    for (const [k, v] of res.headers) if (!k.startsWith('x-middleware-')) renderHeaders[k] = v;
    const nonce = nonceOf(policyOf(res));
    expect(nonce).toBeTruthy();
    expect(getScriptNonceFromHeaders(renderHeaders)).toBe(nonce);
    expect(renderHeaders['x-nonce']).toBe(nonce);
  });

  it('fresh nonce per response', () => {
    const a = nonceOf(policyOf(routeRequest(req('http://demo.localhost/'))));
    const b = nonceOf(policyOf(routeRequest(req('http://demo.localhost/'))));
    expect(a).toBeTruthy();
    expect(a).not.toBe(b);
  });

  it('a client-supplied nonce or CSP request header is never used', () => {
    const res = routeRequest(req('http://demo.localhost/', { 'x-nonce': 'attacker', 'content-security-policy': "script-src 'nonce-attacker'" }));
    expect(fwd(res, 'x-nonce')).not.toBe('attacker');
    expect(fwd(res, 'content-security-policy')).not.toContain('attacker');
    vi.stubEnv('CSP_MODE_STOREFRONT', 'off');
    const off = routeRequest(req('http://demo.localhost/', { 'x-nonce': 'attacker', 'content-security-policy': "script-src 'nonce-attacker'" }));
    expect(fwd(off, 'x-nonce')).toBeNull();
    expect(off.headers.get('x-middleware-override-headers')).not.toMatch(/(^|,)x-nonce(,|$)/);
  });

  it('enforce: one full policy with the framing policy; preview keeps the editor origins', () => {
    vi.stubEnv('CSP_MODE_STOREFRONT', 'enforce');
    const res = routeRequest(req('http://demo.localhost/'));
    expect(res.headers.get('content-security-policy-report-only')).toBeNull();
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toMatch(/^default-src 'self'; script-src 'self' 'nonce-/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('upgrade-insecure-requests'); // *.localhost
    vi.stubEnv('STOREFRONT_EDITOR_ORIGINS', 'http://localhost:5183');
    const preview = routeRequest(req('http://demo.localhost/', { cookie: 'sp_preview=' + 'a'.repeat(40) }));
    expect(preview.headers.get('content-security-policy')).toContain("frame-ancestors 'self' http://localhost:5183");
    expect(preview.headers.get('x-frame-options')).toBeNull();
    vi.stubEnv('NODE_ENV', 'production');
    const prod = routeRequest(req('https://shop.example.com/')).headers.get('content-security-policy')!;
    expect(prod).toContain('upgrade-insecure-requests');
    expect(prod).not.toMatch(/'unsafe-eval'|'strict-dynamic'/);
    expect(prod.split('; ').find((d) => d.startsWith('script-src'))).not.toContain("'unsafe-inline'");
  });

  it('off: framing policy only, as before 9d', () => {
    vi.stubEnv('CSP_MODE_STOREFRONT', 'off');
    const res = routeRequest(req('http://demo.localhost/'));
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(res.headers.get('content-security-policy-report-only')).toBeNull();
  });

  it('sampled responses carry report directives and Reporting-Endpoints', () => {
    vi.stubEnv('CSP_REPORT_SAMPLE_RATE', '1');
    const res = routeRequest(req('http://demo.localhost/'));
    expect(policyOf(res)).toContain('report-uri /api/csp-report; report-to csp');
    expect(res.headers.get('reporting-endpoints')).toBe('csp="/api/csp-report"');
  });

  it('/api/* keeps only the framing policy (no nonce) but gets the shared headers', () => {
    const res = routeRequest(req('http://demo.localhost/api/cart-summary'));
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(res.headers.get('content-security-policy-report-only')).toBeNull();
    expect(fwd(res, 'x-nonce')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('shared headers on pages, token paths keep no-referrer, 400 gets the CSP too', () => {
    const res = routeRequest(req('http://demo.localhost/'));
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');
    expect(res.headers.has('x-xss-protection')).toBe(false);
    expect(routeRequest(req('http://demo.localhost/pay/abc')).headers.get('referrer-policy')).toBe('no-referrer');
    const bad = routeRequest(new NextRequest('http://placeholder/', { headers: { host: 'evil.com@victim' } }));
    expect(bad.status).toBe(400);
    expect(policyOf(bad)).toContain("script-src 'self' 'nonce-");
    expect(bad.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('HSTS: platform vs custom domain, only with HSTS_ENABLED over trusted https, never on localhost', () => {
    vi.stubEnv('HSTS_ENABLED', 'true');
    vi.stubEnv('PLATFORM_DOMAIN', 'storeplix.com');
    vi.stubEnv('TRUSTED_PROXY', 'true');
    const https = { 'x-forwarded-proto': 'https' };
    expect(routeRequest(req('http://demo.storeplix.com/', https)).headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(routeRequest(req('http://shop.example.com/', https)).headers.get('strict-transport-security')).toBe('max-age=7776000');
    expect(routeRequest(req('http://demo.localhost/', https)).headers.get('strict-transport-security')).toBeNull();
    expect(routeRequest(req('http://shop.example.com/', { 'x-forwarded-proto': 'http' })).headers.get('strict-transport-security')).toBeNull();
    vi.stubEnv('TRUSTED_PROXY', '');
    expect(routeRequest(req('http://shop.example.com/', https)).headers.get('strict-transport-security')).toBeNull();
    vi.stubEnv('HSTS_ENABLED', 'false');
    vi.stubEnv('TRUSTED_PROXY', 'true');
    expect(routeRequest(req('http://shop.example.com/', https)).headers.get('strict-transport-security')).toBeNull();
  });

  describe('tracking hosts from the host profile', () => {
    const fetchMock = vi.fn();
    beforeEach(() => {
      vi.stubEnv('STOREFRONT_API_KEY', 'k');
      vi.stubGlobal('fetch', fetchMock);
    });
    afterEach(() => fetchMock.mockReset());

    it('only the providers the store has a pixel for', async () => {
      fetchMock.mockResolvedValue(Response.json({ data: { store: { status: 'active' }, tracking: { meta_pixel_id: '123456789012345', ga4_measurement_id: null, tiktok_pixel_id: null } } }));
      const p = policyOf(await proxy(req('http://meta.localhost/')));
      expect(p).toContain('https://connect.facebook.net');
      expect(p).not.toContain('googletagmanager');
      expect(p).not.toContain('tiktok');
    });

    it('no pixels → no tracking hosts', async () => {
      fetchMock.mockResolvedValue(Response.json({ data: { store: { status: 'active' }, tracking: null } }));
      const p = policyOf(await proxy(req('http://plain.localhost/')));
      expect(p).not.toMatch(/facebook|googletagmanager|tiktok/);
    });

    it('lookup failure → union of all providers for that response', async () => {
      fetchMock.mockRejectedValue(new Error('down'));
      const p = policyOf(await proxy(req('http://down.localhost/')));
      for (const h of ['https://connect.facebook.net', 'https://www.googletagmanager.com', 'https://analytics.tiktok.com']) expect(p).toContain(h);
    });

    it('suspended 503 gets the policy and its <style> carries the nonce', async () => {
      fetchMock.mockResolvedValue(Response.json({ data: { availability: 'suspended' } }));
      const res = await proxy(req('http://susp.localhost/'));
      expect(res.status).toBe(503);
      const nonce = nonceOf(policyOf(res))!;
      expect(nonce).toBeTruthy();
      expect(await res.text()).toContain(`<style nonce="${nonce}">`);
      expect(res.headers.get('content-security-policy')).toBe(`frame-ancestors 'none'; script-src-attr 'nonce-${nonce}'`);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    });
  });
});
