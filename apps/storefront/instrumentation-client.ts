import { clientSentryDsn } from './lib/sentry-config';

/**
 * PHASE-9A §3.4: browser-side Sentry for the storefront. `NEXT_PUBLIC_SENTRY_DSN` is inlined at build time; when it is
 * empty this file does nothing and the SDK chunk is never requested. No merchant code is involved: the DSN and options
 * are platform configuration only.
 */
if (clientSentryDsn()) {
  void import('./lib/sentry-browser').then((m) => m.initBrowserSentry()).catch(() => undefined);
}
