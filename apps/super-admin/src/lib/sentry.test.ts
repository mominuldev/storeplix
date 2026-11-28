import { ApiError } from '@storeplix/api-client';
import type * as SentryReact from '@sentry/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DROPPED_INTEGRATIONS,
  NO_PII_DATA_COLLECTION,
  buildSentryOptions,
  initSentry,
  reportApiFailure,
  reportRenderError,
  resetSentryForTests,
  scrubBreadcrumb,
  scrubEvent,
  setSentryUser,
} from './sentry';

type Mod = typeof SentryReact;
function fakeSdk() {
  return { init: vi.fn(), captureException: vi.fn(), setUser: vi.fn() };
}
const load = (m: ReturnType<typeof fakeSdk>) => vi.fn(async () => m as unknown as Mod);

afterEach(() => {
  resetSentryForTests();
  vi.unstubAllEnvs();
});

describe('Sentry off without a DSN (PHASE-9A §3.4)', () => {
  it('never loads the SDK and reports nothing', async () => {
    const m = fakeSdk();
    const l = load(m);
    expect(await initSentry({ env: { VITE_SENTRY_DSN: '  ' }, load: l })).toBe(false);
    expect(l).not.toHaveBeenCalled();
    reportRenderError(new Error('boom'));
    reportApiFailure(new ApiError(500, 'server_error', 'x'));
    setSentryUser('U1');
    expect(m.captureException).not.toHaveBeenCalled();
  });
});

describe('Sentry with a DSN (P9A-9)', () => {
  it('initialises with no PII, no tracing, no Console integration; reports 5xx/network only with request_id', async () => {
    const m = fakeSdk();
    expect(await initSentry({ env: { VITE_SENTRY_DSN: 'https://k@o.example/1', VITE_SENTRY_ENVIRONMENT: 'production', VITE_APP_RELEASE: 'abc123' }, load: load(m) })).toBe(true);
    const opts = m.init.mock.calls[0]![0];
    expect(opts).toMatchObject({
      dsn: 'https://k@o.example/1',
      environment: 'production',
      release: 'abc123',
      tracesSampleRate: 0,
      dataCollection: NO_PII_DATA_COLLECTION,
      initialScope: { tags: { surface: 'super_admin' } },
    });
    const kept = opts.integrations([{ name: 'Console' }, { name: 'Breadcrumbs' }]);
    expect(kept.map((i: { name: string }) => i.name)).toEqual(['Breadcrumbs']);
    expect(DROPPED_INTEGRATIONS).toContain('Console');

    reportApiFailure(new ApiError(422, 'validation_failed', 'x'));
    reportApiFailure(new ApiError(404, 'not_found', 'x'));
    expect(m.captureException).not.toHaveBeenCalled();
    reportApiFailure(new ApiError(503, 'server_error', 'x', undefined, undefined, 'req-12345678'));
    reportApiFailure(new ApiError(0, 'network_error', 'offline'), 'mutation');
    expect(m.captureException).toHaveBeenCalledTimes(2);
    expect(m.captureException.mock.calls[0]![1]).toEqual({ tags: { kind: 'api_query', request_id: 'req-12345678' } });
    reportRenderError(new Error('render'), 'at Page');
    expect(m.captureException).toHaveBeenCalledTimes(3);
    setSentryUser('U1');
    expect(m.setUser).toHaveBeenCalledWith({ id: 'U1' });
  });

  it('scrubs events with the shared redaction rules and drops expected API errors', () => {
    setSentryUser('U1');
    const event = scrubEvent(
      {
        type: undefined,
        message: 'Failed for 01712345678 with Bearer abc.def.ghi',
        request: { method: 'POST', url: 'https://admin.example/x?token=secret1', cookies: { a: 'b' }, headers: { Authorization: 'x' }, data: '{"password":"p"}' },
        user: { id: 'U9', email: 'a@b.c', ip_address: '1.2.3.4' },
        extra: { password: 'hunter2', phone: '01812345678' },
      },
      { originalException: new ApiError(500, 'server_error', 'x', undefined, undefined, 'req-abcdefgh') },
    )!;
    expect(event.message).toBe('Failed for 017******78 with Bearer [redacted]');
    expect(event.request).toEqual({ method: 'POST', url: 'https://admin.example/x?token=[redacted]' });
    expect(event.user).toEqual({ id: 'U1' });
    expect(event.extra).toEqual({ password: '[redacted]', phone: '018******78' });
    expect(event.tags).toEqual({ surface: 'super_admin', request_id: 'req-abcdefgh' });
    expect(scrubEvent({ type: undefined }, { originalException: new ApiError(403, 'forbidden', 'x') })).toBeNull();
  });

  it('drops console breadcrumbs and keeps fetch method/status/redacted URL only', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'x' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'fetch', data: { url: '/api/v1/x?signature=abc', method: 'POST', status_code: 500, body: 'secret' } })).toEqual({
      category: 'fetch',
      data: { url: '/api/v1/x?signature=[redacted]', method: 'POST', status_code: 500 },
    });
    expect(buildSentryOptions({ VITE_SENTRY_DSN: 'x', MODE: 'staging' }).environment).toBe('staging');
  });
});
