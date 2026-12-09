import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { cspReportContentType, isForwardableReport, readCapped } from '@/lib/csp-report';
import { OTHER_PAGE_TEMPLATE, STOREFRONT_ROUTE_TEMPLATES, pageTemplate } from '@/lib/csp-routes';
import { STOREFRONT_HOST_HEADER } from '@/lib/host';

/** PHASE-9D §2.1 / §2.5: `/api/csp-report` route, the route-template table, and the static nonce rule (S388, S391). */

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

process.env.STOREFRONT_API_KEY = 'sf-secret-key';
process.env.STOREFRONT_API_URL = 'http://api.test';
const { POST } = await import('@/app/api/csp-report/route');

const HOST = 'demo.localhost';
const LEGACY = { 'csp-report': { 'document-uri': 'https://demo.localhost/pay/SECRET?x=1', 'violated-directive': 'script-src', 'blocked-uri': 'inline' } };
const REPORTING = [{ type: 'csp-violation', url: 'https://demo.localhost/', body: { effectiveDirective: 'img-src', blockedURL: 'https://evil.example/x.png', disposition: 'report' } }];

function reportReq(body: string | ReadableStream<Uint8Array>, type = 'application/csp-report', extra: Record<string, string> = {}) {
  return new NextRequest(`http://${HOST}/api/csp-report`, {
    method: 'POST',
    body,
    headers: { 'content-type': type, [STOREFRONT_HOST_HEADER]: HOST, 'x-forwarded-for': '203.0.113.9', ...extra },
    // Node's fetch needs duplex for stream bodies.
    duplex: 'half',
  });
}

describe('POST /api/csp-report', () => {
  const fetchMock = vi.fn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    process.env.TRUSTED_PROXY = 'true';
  });
  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    warn.mockClear();
    log.mockClear();
    error.mockClear();
  });

  it('forwards a legacy report unchanged with key, host and client IP; answers 204', async () => {
    const body = JSON.stringify(LEGACY);
    const res = await POST(reportReq(body));
    expect(res.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('http://api.test/api/v1/storefront/csp-reports');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(body);
    const h = new Headers(init.headers);
    expect(h.get('x-storefront-host')).toBe(HOST);
    expect(h.get('x-storefront-key')).toBe('sf-secret-key');
    expect(h.get('x-storefront-client-ip')).toBe('203.0.113.9');
    expect(h.get('content-type')).toBe('application/csp-report');
    expect(await res.text()).toBe('');
  });

  it('forwards Reporting API arrays (application/reports+json)', async () => {
    const res = await POST(reportReq(JSON.stringify(REPORTING), 'application/reports+json'));
    expect(res.status).toBe(204);
    expect(new Headers((fetchMock.mock.calls[0]![1] as RequestInit).headers).get('content-type')).toBe('application/reports+json');
  });

  it('413 over 16 KB, by Content-Length and by streaming without one; nothing forwarded', async () => {
    const big = JSON.stringify({ 'csp-report': { pad: 'x'.repeat(17000) } });
    expect((await POST(reportReq(big))).status).toBe(413);
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 20; i++) c.enqueue(enc.encode('x'.repeat(1024)));
        c.close();
      },
    });
    expect((await POST(reportReq(stream))).status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('204 without forwarding for bad type, bad JSON, wrong shape, non-csp reports, >20 items, unknown host', async () => {
    const cases: NextRequest[] = [
      reportReq(JSON.stringify(LEGACY), 'text/plain'),
      reportReq('{not json'),
      reportReq(JSON.stringify({ hello: 'world' })),
      reportReq(JSON.stringify([{ type: 'deprecation', body: {} }]), 'application/reports+json'),
      reportReq(JSON.stringify(Array.from({ length: 21 }, () => REPORTING[0])), 'application/reports+json'),
      new NextRequest(`http://${HOST}/api/csp-report`, { method: 'POST', body: JSON.stringify(LEGACY), headers: { 'content-type': 'application/csp-report' } }),
    ];
    for (const r of cases) expect((await POST(r)).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('204 on API error or timeout, and the body is never logged', async () => {
    fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }));
    expect((await POST(reportReq(JSON.stringify(LEGACY)))).status).toBe(204);
    fetchMock.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
    expect((await POST(reportReq(JSON.stringify(LEGACY)))).status).toBe(204);
    const logged = [...warn.mock.calls, ...log.mock.calls, ...error.mock.calls].flat().map(String).join('\n');
    expect(logged).not.toMatch(/SECRET|document-uri|csp-report"|203\.0\.113\.9/);
  });

  it('content type and shape helpers', async () => {
    expect(cspReportContentType('application/csp-report; charset=utf-8')).toBe('application/csp-report');
    expect(cspReportContentType('APPLICATION/JSON')).toBe('application/json');
    expect(cspReportContentType('text/html')).toBeNull();
    expect(cspReportContentType(null)).toBeNull();
    expect(isForwardableReport(JSON.stringify(LEGACY))).toBe(true);
    expect(isForwardableReport(JSON.stringify([]))).toBe(false);
    expect(isForwardableReport('null')).toBe(false);
    expect(await readCapped(null)).toEqual({ ok: true, text: '' });
    const bad = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array([0xff, 0xfe])), c.close()) });
    expect(await readCapped(bad)).toEqual({ ok: false, reason: 'unreadable' });
  });
});

// ---------- route-template table (P9D-5; seam SF → API) ----------
const APP = join(__dirname, '..', 'app');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Every URL route the app serves outside `/api/*`, as a template (`(group)` dropped, catch-all excluded). */
function appRoutes(): string[] {
  return walk(APP)
    .filter((f) => /[/\\](page\.tsx|route\.ts)$/.test(f))
    .map((f) => relative(APP, f).split(sep).slice(0, -1).filter((s) => !/^\(.*\)$/.test(s)))
    .filter((segs) => segs[0] !== 'api' && !segs.some((s) => s.startsWith('[...')))
    .map((segs) => '/' + segs.join('/'));
}

describe('route-template table', () => {
  it('has exactly the app routes (outside /api, without the catch-all)', () => {
    const table = STOREFRONT_ROUTE_TEMPLATES.map((r) => r.template).sort();
    expect(table).toEqual([...new Set(appRoutes())].sort());
  });

  it.each([
    ['/', '/'],
    ['/products/red-shirt?ref=ig', '/products/[slug]'],
    ['https://shop.example.com/c/sale#top', '/c/[slug]'],
    ['/pages/about-us/', '/pages/[slug]'],
    ['/pay/AbCdEf1234567890', '/pay/[token]'],
    ['/pay/result?tran=1', '/pay/result'],
    ['/checkout/thank-you', '/checkout/thank-you'],
    ['/discount/SAVE10', '/discount/[code]'],
    ['/u/abc123/change', '/u/[code]/change'],
    ['/r/abc', '/r/[code]'],
    ['/m/abc', '/m/[code]'],
    ['/search?q=01712345678', '/search'],
    ['/track?order=GS-1041&phone=01712345678', '/track'],
    ['/no/such/page', OTHER_PAGE_TEMPLATE],
    ['/products/a/b', OTHER_PAGE_TEMPLATE],
  ])('%s → %s (no id, slug, code, token or query survives)', (path, template) => {
    expect(pageTemplate(path)).toBe(template);
  });
});

// ---------- static nonce rule (§2.1) ----------
const ROOT = join(__dirname, '..');
const SOURCES = ['app', 'components', 'themes', 'lib']
  .flatMap((d) => walk(join(ROOT, d)))
  .filter((f) => /\.(tsx?|jsx?)$/.test(f));

describe('static nonce rule', () => {
  it('every inline <script>/<style> element in source carries a nonce (JSON-LD data blocks excepted)', () => {
    const offenders: string[] = [];
    for (const f of SOURCES) {
      const src = readFileSync(f, 'utf8');
      // Comments only describe elements; strip them (block, JSX and line comments) before matching.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
      for (const m of code.matchAll(/<(script|style|Script)\b([^>]*)>/g)) {
        const attrs = m[2] ?? '';
        if (m[1] === 'script' && /type=["']application\/ld\+json["']/.test(attrs)) continue;
        if (/\bnonce[=\s{"]/.test(attrs) || /\$\{nonceAttr\}/.test(attrs)) continue;
        offenders.push(`${relative(ROOT, f)}: ${m[0].slice(0, 80)}`);
      }
      if (/from ['"]next\/script['"]/.test(src) && !/nonce=/.test(src)) offenders.push(`${relative(ROOT, f)}: next/script without nonce`);
      if (src.includes('dangerouslySetInnerHTML')) offenders.push(`${relative(ROOT, f)}: dangerouslySetInnerHTML`);
    }
    expect(offenders).toEqual([]);
  });
});
