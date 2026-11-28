import { redactForTelemetry, redactText } from '@storeplix/types';
import type { Breadcrumb, BrowserOptions, ErrorEvent, EventHint } from '@sentry/nextjs';
import { apiPathTemplate, safePath } from './logger';
import { acceptRequestId } from './request-id';

/**
 * PHASE-9A §3.4 / P9A-9: Sentry settings shared by `instrumentation.ts` (server) and `instrumentation-client.ts`
 * (browser). Pure: no SDK import here, only types. Empty DSN = the SDK is never imported or initialised.
 *
 * - `SENTRY_DSN` (server, runtime) and `NEXT_PUBLIC_SENTRY_DSN` (browser, inlined at build time).
 * - `release` = `NEXT_PUBLIC_APP_RELEASE` (git SHA, inlined for the browser); `environment` = `SENTRY_ENVIRONMENT`
 *   on the server; the browser bundle cannot read a non-public variable, so it uses
 *   `NEXT_PUBLIC_SENTRY_ENVIRONMENT` when set, else the Node mode.
 * - No PII (SDK v11 `dataCollection` everything off — the replacement of `sendDefaultPii: false`), no tracing, no trace
 *   headers to the API, no console breadcrumbs, URLs reduced to templates / token-free paths, shopper never identified.
 */

export const SENTRY_SURFACE = 'storefront';

export function appRelease(): string | undefined {
  return process.env.NEXT_PUBLIC_APP_RELEASE?.trim() || undefined;
}

export function serverSentryDsn(): string {
  return (process.env.SENTRY_DSN ?? '').trim();
}

/** Must stay a literal `process.env.NEXT_PUBLIC_…` read so Next inlines it into the browser bundle. */
export function clientSentryDsn(): string {
  return (process.env.NEXT_PUBLIC_SENTRY_DSN ?? '').trim();
}

export function serverSentryEnvironment(): string {
  return process.env.SENTRY_ENVIRONMENT?.trim() || process.env.NODE_ENV || 'production';
}

export function clientSentryEnvironment(): string {
  return process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT?.trim() || process.env.NODE_ENV || 'production';
}

/** P9A-9 `sendDefaultPii: false`, expressed with the v11 `dataCollection` option. */
export const NO_PII_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
} as const;

/** Default integrations removed: console breadcrumbs (§3.4). */
export const DROPPED_INTEGRATIONS: readonly string[] = ['Console'];

/** An API URL → its path template; any other URL → path without query, fragment or per-shopper tokens. */
export function safeUrl(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url, 'http://placeholder').pathname;
  } catch {
    return '{unparseable}';
  }
  return pathname.startsWith('/api/v1/') ? apiPathTemplate(pathname) : safePath(pathname);
}

const URL_KEYS = ['url', 'from', 'to'] as const;

/** No console breadcrumbs; fetch/xhr/http keep method, status and a safe URL only; navigation paths token-free. */
export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb | null {
  if (crumb.category === 'console') return null;
  const out: Breadcrumb = { ...crumb };
  if (out.message) out.message = redactText(out.message);
  if (out.data) {
    const data = out.data as Record<string, unknown>;
    if (out.category === 'fetch' || out.category === 'xhr' || out.category === 'http') {
      out.data = { method: data.method, status_code: data.status_code, url: typeof data.url === 'string' ? safeUrl(data.url) : undefined };
    } else {
      const next: Record<string, unknown> = redactForTelemetry({ ...data });
      for (const key of URL_KEYS) if (typeof data[key] === 'string') next[key] = safeUrl(data[key] as string);
      out.data = next;
    }
  }
  return out;
}

const SAFE_TAGS = new Set(['surface', 'tenant_id', 'store_id', 'request_id', 'host']);

/** `beforeSend`: redaction (P9A-8), request reduced to method + safe URL, no user at all (shoppers are anonymous). */
export function scrubEvent(event: ErrorEvent, _hint?: EventHint): ErrorEvent {
  const e: ErrorEvent = { ...event };
  if (e.message) e.message = redactText(e.message);
  if (e.logentry) e.logentry = redactForTelemetry(e.logentry);
  if (e.exception?.values) {
    e.exception = { ...e.exception, values: e.exception.values.map((v) => ({ ...v, value: v.value === undefined ? undefined : redactText(v.value) })) };
  }
  if (e.request) e.request = { method: e.request.method, url: e.request.url ? safeUrl(e.request.url) : undefined };
  if (e.transaction) e.transaction = safePath(e.transaction);
  if (e.extra) e.extra = redactForTelemetry(e.extra);
  if (e.contexts) e.contexts = redactForTelemetry(e.contexts);
  if (e.breadcrumbs) e.breadcrumbs = e.breadcrumbs.map(scrubBreadcrumb).filter((b): b is Breadcrumb => b !== null);
  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(e.tags ?? {})) {
    if (v === undefined || v === null) continue;
    if (k === 'request_id') {
      const id = acceptRequestId(String(v));
      if (id) tags[k] = id;
    } else tags[k] = SAFE_TAGS.has(k) ? String(v) : redactText(String(v));
  }
  tags.surface = SENTRY_SURFACE;
  e.tags = tags;
  delete e.user;
  delete e.server_name;
  return e;
}

export interface StorefrontSentryInput {
  dsn: string;
  environment: string;
  release: string | undefined;
}

/** Options common to the server and browser SDKs (exported for tests). */
export function storefrontSentryOptions({ dsn, environment, release }: StorefrontSentryInput) {
  return {
    dsn,
    environment,
    release,
    dataCollection: { ...NO_PII_DATA_COLLECTION, httpBodies: [] },
    tracesSampleRate: 0,
    tracePropagationTargets: [],
    sendClientReports: false,
    maxBreadcrumbs: 50,
    initialScope: { tags: { surface: SENTRY_SURFACE } },
    beforeSend: (event: ErrorEvent, hint: EventHint) => scrubEvent(event, hint),
    beforeBreadcrumb: (crumb: Breadcrumb) => scrubBreadcrumb(crumb),
    integrations: <I extends { name: string }>(defaults: I[]) => defaults.filter((i) => !DROPPED_INTEGRATIONS.includes(i.name)),
  } satisfies Partial<BrowserOptions>;
}
