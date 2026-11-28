import { ApiError } from '@storeplix/api-client';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as SentryReact from '@sentry/react';
import type { ErrorEvent } from '@sentry/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppErrorBoundary } from '../lib/AppErrorBoundary';
import {
  buildSentryOptions,
  initSentry,
  isReportableApiError,
  reportApiFailure,
  reportRenderError,
  resetSentryForTests,
  scrubBreadcrumb,
  scrubEvent,
} from '../lib/sentry';

// PHASE-9A §14.1 WEB: Sentry init gated by the DSN, beforeSend redaction, what is (not) reported, the error boundary.

type SentryModule = typeof SentryReact;

function fakeSdk() {
  const init = vi.fn();
  const captureException = vi.fn();
  const mod = { init, captureException } as unknown as SentryModule;
  return { mod, init, captureException, load: vi.fn(async () => mod) };
}

const DSN_ENV = { VITE_SENTRY_DSN: 'https://public@errors.example.com/1', VITE_SENTRY_ENVIRONMENT: 'staging', VITE_APP_RELEASE: 'abc1234', MODE: 'production' };

afterEach(() => {
  resetSentryForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Sentry init (P9A-9, S360)', () => {
  it('does not load the SDK or send anything with an empty DSN', async () => {
    const sdk = fakeSdk();
    expect(await initSentry({ env: { VITE_SENTRY_DSN: '' }, load: sdk.load })).toBe(false);
    expect(await initSentry({ env: { VITE_SENTRY_DSN: '   ' }, load: sdk.load })).toBe(false);
    expect(await initSentry({ env: {}, load: sdk.load })).toBe(false);
    expect(sdk.load).not.toHaveBeenCalled();
    reportRenderError(new Error('boom'));
    reportApiFailure(new ApiError(500, 'server_error', 'x'));
    expect(sdk.captureException).not.toHaveBeenCalled();
  });

  it('initialises with no PII (v11 dataCollection), no tracing, release and environment from env, console breadcrumbs off', async () => {
    const sdk = fakeSdk();
    expect(await initSentry({ env: DSN_ENV, load: sdk.load })).toBe(true);
    expect(sdk.init).toHaveBeenCalledTimes(1);
    const opts = sdk.init.mock.calls[0]![0] as ReturnType<typeof buildSentryOptions> & { integrations: (d: Array<{ name: string }>) => Array<{ name: string }> };
    expect(opts).toMatchObject({
      dsn: DSN_ENV.VITE_SENTRY_DSN,
      environment: 'staging',
      release: 'abc1234',
      dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false },
      tracesSampleRate: 0,
      tracePropagationTargets: [],
      initialScope: { tags: { surface: 'merchant' } },
    });
    const integrations = opts.integrations([{ name: 'Breadcrumbs' }, { name: 'Console' }, { name: 'GlobalHandlers' }]);
    expect(integrations.map((i) => i.name)).toEqual(['Breadcrumbs', 'GlobalHandlers']);
  });

  it('defaults the environment to the Vite mode and leaves release unset without a SHA', () => {
    const opts = buildSentryOptions({ VITE_SENTRY_DSN: 'https://k@e.example.com/1', MODE: 'development' });
    expect(opts.environment).toBe('development');
    expect(opts.release).toBeUndefined();
  });

  it('reports render errors and only network / 5xx API errors, with the request id tag', async () => {
    vi.stubEnv('VITE_SENTRY_DSN', DSN_ENV.VITE_SENTRY_DSN);
    const sdk = fakeSdk();
    await initSentry({ env: DSN_ENV, load: sdk.load });

    for (const status of [401, 403, 404, 409, 419, 422, 429]) reportApiFailure(new ApiError(status, 'x', 'x'));
    reportApiFailure(new Error('not an api error'));
    expect(sdk.captureException).not.toHaveBeenCalled();

    reportApiFailure(new ApiError(503, 'server_error', 'down', undefined, undefined, '01JREQUESTID0000000000000'));
    reportApiFailure(new ApiError(0, 'network_error', 'offline'), 'mutation');
    reportRenderError(new Error('render'), '\n  at Widget');
    expect(sdk.captureException).toHaveBeenCalledTimes(3);
    expect(sdk.captureException.mock.calls[0]![1]).toEqual({ tags: { kind: 'api_query', request_id: '01JREQUESTID0000000000000' } });
    expect(sdk.captureException.mock.calls[1]![1]).toEqual({ tags: { kind: 'api_mutation' } });
    expect(sdk.captureException.mock.calls[2]![1]).toMatchObject({ tags: { kind: 'render' } });
  });

  it('classifies reportable API errors', () => {
    expect(isReportableApiError(new ApiError(0, 'network_error', ''))).toBe(true);
    expect(isReportableApiError(new ApiError(500, 'x', ''))).toBe(true);
    expect(isReportableApiError(new ApiError(499, 'x', ''))).toBe(false);
    expect(isReportableApiError(new TypeError('x'))).toBe(false);
  });
});

describe('beforeSend redaction (P9A-8, S350)', () => {
  const event = (): ErrorEvent => ({
    type: undefined,
    event_id: 'e1',
    message: 'call 01712345678 with Bearer abc.def.ghi',
    exception: { values: [{ type: 'Error', value: 'token=sp_live_ABCDEFGHIJKLMNOPQRST failed for card 4111 1111 1111 1111' }] },
    request: { url: 'https://app.example.com/orders?token=secret123', method: 'GET', headers: { Cookie: 'sp=1', Authorization: 'Bearer x' }, cookies: { sp: '1' }, data: { password: 'p' }, query_string: 'token=secret123' },
    extra: { password: 'hunter2', nested: { customer_phone: '01812345678', note: 'otp?code=123456' } },
    contexts: { form: { api_key: 'k', webhook_secret: 's' } },
    breadcrumbs: [
      { category: 'console', message: 'console 01712345678' },
      { category: 'fetch', data: { method: 'POST', url: '/api/v1/x?signature=abc', status_code: 500, request_body: '{"password":"p"}' } },
      { category: 'navigation', data: { from: '/a', to: '/b?token=zzz' } },
    ],
    user: { id: 'u1', email: 'a@b.c', ip_address: '1.2.3.4', username: 'x' },
    tags: { custom: 'phone 01912345678' },
  });

  it('removes secrets, masks phones, strips the request and keeps the user id only', () => {
    const out = scrubEvent(event(), undefined, { getTenantId: () => 'T1', getStoreId: () => 'S1' })!;
    const json = JSON.stringify(out);
    for (const secret of ['hunter2', '01712345678', '01812345678', '01912345678', 'sp_live_ABCDEFGHIJKLMNOPQRST', '4111 1111 1111 1111', 'secret123', 'abc.def.ghi', 'zzz', 'a@b.c', '1.2.3.4', 'Cookie', 'query_string', 'request_body', 'console 017']) {
      expect(json).not.toContain(secret);
    }
    expect(out.message).toBe('call 017******78 with Bearer [redacted]');
    expect(out.request).toEqual({ method: 'GET', url: 'https://app.example.com/orders?token=[redacted]' });
    expect(out.extra).toEqual({ password: '[redacted]', nested: { customer_phone: '018******78', note: 'otp?code=[redacted]' } });
    expect(out.contexts).toEqual({ form: { api_key: '[redacted]', webhook_secret: '[redacted]' } });
    expect(out.breadcrumbs).toHaveLength(2);
    expect(out.breadcrumbs![0]!.data).toEqual({ method: 'POST', status_code: 500, url: '/api/v1/x?signature=[redacted]' });
    expect(out.user).toEqual({ id: 'u1' });
    expect(out.tags).toMatchObject({ surface: 'merchant', tenant_id: 'T1', store_id: 'S1', custom: 'phone 019******78' });
  });

  it('drops expected 4xx API errors even when unhandled, and tags the request id of 5xx', () => {
    expect(scrubEvent(event(), { originalException: new ApiError(422, 'validation_failed', 'x') })).toBeNull();
    const out = scrubEvent(event(), { originalException: new ApiError(500, 'server_error', 'x', undefined, undefined, 'req-12345678') })!;
    expect(out.tags?.request_id).toBe('req-12345678');
  });

  it('drops console breadcrumbs and fetch bodies', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'x' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'xhr', data: { url: '/x?otp=1234', response_body: 'r', method: 'GET', status_code: 200 } })).toEqual({
      category: 'xhr',
      data: { method: 'GET', status_code: 200, url: '/x?otp=[redacted]' },
    });
  });
});

describe('AppErrorBoundary', () => {
  function Boom(): never {
    throw new Error('render failed with 01712345678');
  }

  it('shows the error state without the error text and reloads on demand', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onReload = vi.fn();
    render(
      <AppErrorBoundary onReload={onReload}>
        <Boom />
      </AppErrorBoundary>,
    );
    expect(screen.getByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument();
    expect(screen.queryByText(/01712345678/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reload page' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('reports the render error to Sentry when enabled', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('VITE_SENTRY_DSN', DSN_ENV.VITE_SENTRY_DSN);
    const sdk = fakeSdk();
    await initSentry({ env: DSN_ENV, load: sdk.load });
    render(
      <AppErrorBoundary>
        <Boom />
      </AppErrorBoundary>,
    );
    expect(sdk.captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ tags: { kind: 'render' } }));
  });

  it('renders children when nothing fails', () => {
    render(
      <AppErrorBoundary>
        <p>fine</p>
      </AppErrorBoundary>,
    );
    expect(screen.getByText('fine')).toBeInTheDocument();
  });
});
