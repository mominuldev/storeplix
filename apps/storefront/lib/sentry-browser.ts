import * as Sentry from '@sentry/nextjs';
import { appRelease, clientSentryDsn, clientSentryEnvironment, storefrontSentryOptions } from './sentry-config';

/**
 * PHASE-9A §3.4: the browser SDK. Only ever loaded through a dynamic import guarded by `NEXT_PUBLIC_SENTRY_DSN`
 * (instrumentation-client.ts, app/error.tsx), so shoppers of a deployment without a DSN never download it.
 */
let started = false;

export function initBrowserSentry(): boolean {
  const dsn = clientSentryDsn();
  if (!dsn) return false;
  if (!started) {
    Sentry.init(storefrontSentryOptions({ dsn, environment: clientSentryEnvironment(), release: appRelease() }));
    started = true;
  }
  return true;
}

/** A client render error caught by `app/error.tsx` (server errors carry a digest and were reported on the server). */
export function captureRenderError(error: unknown) {
  if (initBrowserSentry()) Sentry.captureException(error, { tags: { kind: 'render' } });
}
