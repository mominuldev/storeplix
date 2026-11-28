import type { Instrumentation } from 'next';
import { safePath } from './lib/logger';
import { REQUEST_ID_HEADER_KEY, acceptRequestId } from './lib/request-id';
import { STOREFRONT_HOST_HEADER } from './lib/host';
import { appRelease, serverSentryDsn, serverSentryEnvironment, storefrontSentryOptions } from './lib/sentry-config';

/**
 * PHASE-9A §3.4: server-side Sentry for the storefront (Node runtime only). With `SENTRY_DSN` empty the SDK is never
 * imported, so nothing is initialised and nothing is sent. No `withSentryConfig`, no tunnel route, no source-map
 * upload (Q392): errors reach Sentry through Next's `onRequestError` hook below.
 */
let enabled = false;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const dsn = serverSentryDsn();
  if (!dsn) return;
  const Sentry = await import('@sentry/nextjs');
  Sentry.init(storefrontSentryOptions({ dsn, environment: serverSentryEnvironment(), release: appRelease() }));
  enabled = true;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const v = headers[name];
  return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? null) : null;
}

/**
 * Server component, route handler, action and proxy errors. Only the method and a token-free path are passed on —
 * never the request headers (cookies, preview/cart tokens) — plus the request id and shop host as tags.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (!enabled) return;
  const Sentry = await import('@sentry/nextjs');
  const requestId = acceptRequestId(headerValue(request.headers, REQUEST_ID_HEADER_KEY));
  const host = headerValue(request.headers, STOREFRONT_HOST_HEADER);
  Sentry.withScope((scope) => {
    if (requestId) scope.setTag('request_id', requestId);
    if (host) scope.setTag('host', host);
    Sentry.captureRequestError(error, { path: safePath(request.path), method: request.method, headers: {} }, context);
  });
};
