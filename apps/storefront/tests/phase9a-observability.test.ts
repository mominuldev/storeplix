import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ErrorEvent } from '@sentry/nextjs';

// PHASE-9A §14.1 SF: JSON logger + redaction; request id kept/created by proxy.ts and forwarded on API calls;
// /api/health 200 without the API; Sentry gated by the DSN with beforeSend redaction (S350, S351, S360).

const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock('next/headers', () => ({ headers: async () => requestHeaders.current }));

const sentry = vi.hoisted(() => ({
  init: vi.fn(),
  withScope: vi.fn(),
  captureRequestError: vi.fn(),
  captureException: vi.fn(),
  scopeTags: {} as Record<string, string>,
}));
vi.mock('@sentry/nextjs', () => ({
  init: sentry.init,
  captureRequestError: sentry.captureRequestError,
  captureException: sentry.captureException,
  withScope: (fn: (scope: { setTag: (k: string, v: string) => void }) => void) => {
    sentry.withScope();
    fn({ setTag: (k, v) => void (sentry.scopeTags[k] = v) });
  },
}));

import { formatLogLine, logger, safePath, setLogSink } from '@/lib/logger';
import { acceptRequestId, isSharedCacheFetch, newRequestId, requestIdFrom, withRequestId } from '@/lib/request-id';
import { apiFetch, apiPathTemplate, currentRequestId } from '@/lib/api-call';
import { healthPassThrough, proxy, routeRequest } from '@/proxy';
import { GET as healthGet, dynamic as healthDynamic } from '@/app/api/health/route';
import { NO_PII_DATA_COLLECTION, safeUrl, scrubBreadcrumb, scrubEvent, storefrontSentryOptions } from '@/lib/sentry-config';

const ID = '01JD5ZKQ6V8T3N2M1A0B9C8D7E';
const forwardedId = (res: Response) => res.headers.get('x-middleware-request-x-request-id');

let lines: string[] = [];
let restoreSink: ((line: string) => void) | null = null;
beforeEach(() => {
  lines = [];
  restoreSink = setLogSink((l) => lines.push(l));
  requestHeaders.current = new Headers();
});
afterEach(() => {
  if (restoreSink) setLogSink(restoreSink);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sentry.init.mockReset();
  sentry.captureRequestError.mockReset();
  sentry.captureException.mockReset();
  sentry.withScope.mockReset();
  sentry.scopeTags = {};
});

describe('logger (P9A-3, P9A-8)', () => {
  it('writes one JSON object per line with the contract fields', () => {
    logger.info('page.render', { request_id: ID, host: 'demo.localhost', path: '/products/shirt?utm=x', store_id: 'S1', status: 200, duration_ms: 12 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    const rec = JSON.parse(lines[0]!);
    expect(rec).toMatchObject({ level: 'info', msg: 'page.render', request_id: ID, host: 'demo.localhost', path: '/products/shirt', store_id: 'S1', status: 200, duration_ms: 12 });
    expect(Number.isNaN(Date.parse(rec.time))).toBe(false);
  });

  it('redacts secrets, tokens, cards and BD phones; masks per-shopper link tokens in paths', () => {
    const line = formatLogLine('error', 'failed for 01712345678 with Bearer abc123', {
      path: '/pay/PLTOKEN123456?x=1',
      password: 'hunter2',
      webhook_secret: 'ws',
      customer_phone: '+8801812345678',
      note: 'card 4111 1111 1111 1111, key sp_live_ABCDEFGHIJKLMNOPQRST, url /x?token=abc',
    });
    for (const leak of ['01712345678', 'abc123', 'PLTOKEN123456', 'hunter2', '"ws"', '01812345678', '4111 1111 1111 1111', 'sp_live_ABCDEFGHIJKLMNOPQRST', 'token=abc']) {
      expect(line).not.toContain(leak);
    }
    const rec = JSON.parse(line);
    expect(rec.msg).toBe('failed for 017******78 with Bearer [redacted]');
    expect(rec.path).toBe('/pay/{token}');
    expect(rec.password).toBe('[redacted]');
    expect(rec.customer_phone).toBe('+880********78');
  });

  it('keeps a valid request id intact and drops an invalid one', () => {
    expect(JSON.parse(formatLogLine('info', 'x', { request_id: 'abc01712345678xyz' })).request_id).toBe('abc01712345678xyz');
    expect(JSON.parse(formatLogLine('info', 'x', { request_id: 'bad\nid "x"' })).request_id).toBeUndefined();
  });

  it('honours STOREFRONT_LOG_LEVEL', () => {
    vi.stubEnv('STOREFRONT_LOG_LEVEL', 'warn');
    logger.info('quiet');
    logger.warn('loud');
    expect(lines.map((l) => JSON.parse(l).msg)).toEqual(['loud']);
  });

  it('safePath strips query, fragment and link tokens', () => {
    expect(safePath('/u/AbCdEf1234#x')).toBe('/u/{token}');
    expect(safePath('/r/abc/extra?y')).toBe('/r/{token}/extra');
    expect(safePath('/checkout?step=2')).toBe('/checkout');
  });
});

describe('request id (P9A-4, S351)', () => {
  it('creates ULIDs and accepts only the contract pattern', () => {
    const id = newRequestId();
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(newRequestId()).not.toBe(id);
    expect(acceptRequestId('nginx-req.1234')).toBe('nginx-req.1234');
    for (const bad of ['short', 'a'.repeat(65), 'has space id', 'line\nbreak1', 'quote"id12', '', null, undefined]) expect(acceptRequestId(bad)).toBeNull();
  });

  it('keeps a valid inbound id and replaces an invalid one', () => {
    expect(requestIdFrom(new Headers({ 'x-request-id': ID }))).toBe(ID);
    const fresh = requestIdFrom(new Headers({ 'x-request-id': 'x'.repeat(100) }));
    expect(fresh).toMatch(/^[0-9A-Z]{26}$/);
  });

  it('adds the header to no-store fetches only (shared-cache keys include headers)', () => {
    const publicInit = { headers: { Accept: 'application/json' }, next: { tags: ['store:demo'], revalidate: 300 } };
    expect(isSharedCacheFetch(publicInit)).toBe(true);
    expect(withRequestId(publicInit, ID)).toBe(publicInit);
    const noStore = { headers: { Accept: 'application/json' }, cache: 'no-store' as const };
    expect(withRequestId(noStore, ID).headers).toEqual({ Accept: 'application/json', 'X-Request-Id': ID });
    const h = withRequestId({ headers: new Headers({ a: '1' }) }, ID).headers as Headers;
    expect(h.get('x-request-id')).toBe(ID);
    expect(withRequestId(noStore, null)).toBe(noStore);
  });
});

describe('proxy.ts request id', () => {
  const req = (path: string, headers: Record<string, string>) => new NextRequest(`http://placeholder${path}`, { headers });

  it('keeps a valid inbound id on the request and the response', () => {
    const res = routeRequest(req('/', { host: 'demo.localhost', 'x-request-id': ID }));
    expect(res.headers.get('X-Request-Id')).toBe(ID);
    expect(forwardedId(res)).toBe(ID);
  });

  it('replaces a missing or malformed id (no log injection) with the same fresh id on both sides', () => {
    for (const headers of <Array<Record<string, string>>>[{ host: 'demo.localhost' }, { host: 'demo.localhost', 'x-request-id': 'evil"\u0001id' }, { host: 'demo.localhost', 'x-request-id': 'z'.repeat(80) }]) {
      const res = routeRequest(req('/', headers));
      const id = res.headers.get('X-Request-Id');
      expect(id).toMatch(/^[0-9A-Z]{26}$/);
      expect(forwardedId(res)).toBe(id);
    }
  });

  it('returns the id on proxy-made answers (400, preview redirect)', () => {
    expect(routeRequest(req('/', { host: 'evil.com@victim', 'x-request-id': ID })).headers.get('X-Request-Id')).toBe(ID);
    const redirect = routeRequest(req('/?preview=abc', { host: 'demo.localhost', 'x-request-id': ID }));
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get('X-Request-Id')).toBe(ID);
  });

  it('passes /api/health through without host handling or a suspension lookup', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('STOREFRONT_API_KEY', 'k');
    const res = await proxy(req('/api/health', { host: 'evil.com@victim', 'x-request-id': ID }));
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Request-Id')).toBe(ID);
    expect(res.headers.get('x-middleware-request-x-storeplix-host')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(forwardedId(healthPassThrough(req('/api/health', {})))).toMatch(/^[0-9A-Z]{26}$/);
  });
});

describe('API calls forward the id and log api.call', () => {
  const okResponse = (status = 200) => new Response('{}', { status, headers: { 'X-Request-Id': 'api-side-0001' } });

  it('reads the id the proxy set', async () => {
    requestHeaders.current = new Headers({ 'x-request-id': ID });
    expect(await currentRequestId()).toBe(ID);
    requestHeaders.current = new Headers({ 'x-request-id': 'bad id' });
    expect(await currentRequestId()).toBeNull();
  });

  it('forwards X-Request-Id on no-store calls and not on shared-cached ones; quiet when fast and ok', async () => {
    requestHeaders.current = new Headers({ 'x-request-id': ID });
    const fetchSpy = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchSpy);
    await apiFetch('http://api/api/v1/storefront/cart', { method: 'POST', cache: 'no-store', headers: { Accept: 'application/json' } }, { host: 'demo.localhost' });
    await apiFetch('http://api/api/v1/storefront/config', { headers: { Accept: 'application/json' }, next: { tags: ['store:demo.localhost'], revalidate: 60 } });
    const calls = fetchSpy.mock.calls as unknown as Array<[string, RequestInit]>;
    expect((calls[0]![1].headers as Record<string, string>)['X-Request-Id']).toBe(ID);
    expect((calls[1]![1].headers as Record<string, string>)['X-Request-Id']).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('logs 5xx and network failures with the path template only', async () => {
    requestHeaders.current = new Headers({ 'x-request-id': ID });
    vi.stubGlobal('fetch', vi.fn(async () => okResponse(503)));
    await apiFetch('http://api/api/v1/storefront/payment-links/SECRET_TOKEN_1/pay?x=1', { method: 'POST', cache: 'no-store' }, { host: 'demo.localhost' });
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed 01712345678'))));
    await expect(apiFetch('http://api/api/v1/storefront/orders/track', { cache: 'no-store' })).rejects.toThrow(TypeError);
    expect(lines).toHaveLength(2);
    const [a, b] = lines.map((l) => JSON.parse(l));
    expect(a).toMatchObject({ level: 'error', msg: 'api.call', request_id: ID, host: 'demo.localhost', api_path: '/api/v1/storefront/payment-links/{param}/pay', method: 'POST', status: 503, api_request_id: 'api-side-0001' });
    expect(b).toMatchObject({ level: 'error', msg: 'api.call', status: 0, api_path: '/api/v1/storefront/orders/track', error: 'TypeError' });
    expect(lines.join('\n')).not.toContain('SECRET_TOKEN_1');
  });

  it('logs slow calls as warnings', async () => {
    let t = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (t += 1500));
    vi.stubGlobal('fetch', vi.fn(async () => okResponse()));
    await apiFetch('http://api/api/v1/storefront/products/blue-shirt', { cache: 'no-store' });
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'warn', msg: 'api.call', api_path: '/api/v1/storefront/products/{param}', status: 200 });
  });

  it('templates API paths', () => {
    expect(apiPathTemplate('http://api/api/v1/storefront/unsubscribe/AbCdEfGhIj')).toBe('/api/v1/storefront/unsubscribe/{param}');
    expect(apiPathTemplate('/api/v1/storefront/cart/items/01J000/x')).toBe('/api/v1/storefront/cart/items/{param}/{param}');
    expect(apiPathTemplate('/api/v1/geo/bd')).toBe('/api/v1/geo/bd');
  });
});

describe('GET /api/health (§4.4)', () => {
  it('answers 200 with status, version and time without calling the API', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('NEXT_PUBLIC_APP_RELEASE', 'abc1234');
    const res = healthGet();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.data).toMatchObject({ status: 'ok', version: 'abc1234' });
    expect(Number.isNaN(Date.parse(body.data.time))).toBe(false);
    expect(Object.keys(body.data).sort()).toEqual(['status', 'time', 'version']);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(healthDynamic).toBe('force-dynamic');
  });

  it('reports version dev without a release', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_RELEASE', '');
    expect((await healthGet().json()).data.version).toBe('dev');
  });
});

describe('Sentry (P9A-9, S360)', () => {
  it('server: no SDK init with an empty DSN, init with no PII / no tracing when set', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('SENTRY_DSN', '');
    vi.resetModules();
    let inst = await import('@/instrumentation');
    await inst.register();
    expect(sentry.init).not.toHaveBeenCalled();
    await inst.onRequestError!(new Error('x'), { path: '/', method: 'GET', headers: {} }, { routerKind: 'App Router', routePath: '/', routeType: 'render', revalidateReason: undefined, renderSource: 'react-server-components' });
    expect(sentry.captureRequestError).not.toHaveBeenCalled();

    vi.stubEnv('SENTRY_DSN', 'https://k@errors.example.com/2');
    vi.stubEnv('SENTRY_ENVIRONMENT', 'staging');
    vi.stubEnv('NEXT_PUBLIC_APP_RELEASE', 'abc1234');
    vi.resetModules();
    inst = await import('@/instrumentation');
    await inst.register();
    expect(sentry.init).toHaveBeenCalledTimes(1);
    expect(sentry.init.mock.calls[0]![0]).toMatchObject({
      dsn: 'https://k@errors.example.com/2',
      environment: 'staging',
      release: 'abc1234',
      tracesSampleRate: 0,
      tracePropagationTargets: [],
      dataCollection: NO_PII_DATA_COLLECTION,
      initialScope: { tags: { surface: 'storefront' } },
    });

    await inst.onRequestError!(
      new Error('boom'),
      { path: '/pay/LINKTOKEN99?x=1', method: 'GET', headers: { 'x-request-id': ID, cookie: 'sp_cart=secret', 'x-storeplix-host': 'demo.localhost' } },
      { routerKind: 'App Router', routePath: '/pay/[token]', routeType: 'render', revalidateReason: undefined, renderSource: 'react-server-components' },
    );
    expect(sentry.captureRequestError).toHaveBeenCalledWith(expect.any(Error), { path: '/pay/{token}', method: 'GET', headers: {} }, expect.objectContaining({ routePath: '/pay/[token]' }));
    expect(sentry.scopeTags).toEqual({ request_id: ID, host: 'demo.localhost' });
  });

  it('server: does nothing on the edge runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge');
    vi.stubEnv('SENTRY_DSN', 'https://k@errors.example.com/2');
    vi.resetModules();
    await (await import('@/instrumentation')).register();
    expect(sentry.init).not.toHaveBeenCalled();
  });

  it('browser: instrumentation-client does not load the SDK without NEXT_PUBLIC_SENTRY_DSN', async () => {
    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', '');
    vi.resetModules();
    await import('@/instrumentation-client');
    await new Promise((r) => setTimeout(r, 0));
    expect(sentry.init).not.toHaveBeenCalled();

    vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', 'https://k@errors.example.com/3');
    vi.resetModules();
    await import('@/instrumentation-client');
    await vi.waitFor(() => expect(sentry.init).toHaveBeenCalledTimes(1));
    expect(sentry.init.mock.calls[0]![0]).toMatchObject({ dsn: 'https://k@errors.example.com/3', tracesSampleRate: 0 });
  });

  it('options drop console breadcrumbs', () => {
    const opts = storefrontSentryOptions({ dsn: 'x', environment: 'e', release: undefined });
    expect(opts.integrations([{ name: 'Console' }, { name: 'Breadcrumbs' }, { name: 'Http' }]).map((i) => i.name)).toEqual(['Breadcrumbs', 'Http']);
  });

  it('beforeSend redacts and never identifies the shopper', () => {
    const event: ErrorEvent = {
      type: undefined,
      message: 'checkout failed for 01712345678',
      exception: { values: [{ type: 'Error', value: 'Bearer abc.def.ghi rejected; card 4111111111111111' }] },
      request: { url: 'https://demo.localhost/u/UNSUBCODE1?token=x', method: 'GET', headers: { cookie: 'sp_cart=1' }, cookies: { sp_cart: '1' }, data: '{"phone":"01712345678"}' },
      extra: { customer_phone: '01812345678', cart_token: 'ct' },
      user: { id: 'x', ip_address: '1.1.1.1' },
      server_name: 'storefront-1',
      tags: { request_id: ID, custom: '01912345678' },
      breadcrumbs: [
        { category: 'console', message: 'log' },
        { category: 'fetch', data: { url: 'http://api/api/v1/storefront/payment-links/TOKENZ/pay', method: 'POST', status_code: 500, request_body: 'x' } },
        { category: 'navigation', data: { from: '/m/MAGIC123', to: '/checkout?step=1' } },
      ],
    };
    const out = scrubEvent(event);
    const json = JSON.stringify(out);
    for (const leak of ['01712345678', '01812345678', '01912345678', 'abc.def.ghi', '4111111111111111', 'UNSUBCODE1', 'TOKENZ', 'MAGIC123', '"ct"', 'sp_cart', '1.1.1.1', 'storefront-1', 'request_body']) {
      expect(json).not.toContain(leak);
    }
    expect(out.request).toEqual({ method: 'GET', url: '/u/{token}' });
    expect(out.user).toBeUndefined();
    expect(out.tags).toEqual({ request_id: ID, custom: '019******78', surface: 'storefront' });
    expect(out.breadcrumbs).toEqual([
      { category: 'fetch', data: { url: '/api/v1/storefront/payment-links/{param}/pay', method: 'POST', status_code: 500 } },
      { category: 'navigation', data: { from: '/m/{token}', to: '/checkout' } },
    ]);
  });

  it('scrubs breadcrumbs and URLs', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'x' })).toBeNull();
    expect(safeUrl('https://shop.example.com/pay/abc?x=1')).toBe('/pay/{token}');
    expect(safeUrl('/api/v1/storefront/products/slug')).toBe('/api/v1/storefront/products/{param}');
  });
});
