import { ApiError } from '@storeplix/api-client';
import { redactForTelemetry, redactText } from '@storeplix/types';
import type * as SentryReact from '@sentry/react';
import type { Breadcrumb, BreadcrumbHint, BrowserOptions, ErrorEvent, EventHint } from '@sentry/react';

/**
 * PHASE-9A §3.4 / P9A-9: Sentry for the super admin, off by default. Same approach as the merchant dashboard
 * (apps/merchant-dashboard/src/lib/sentry.ts).
 *
 * This module never imports the SDK statically: `@sentry/react` is a separate chunk fetched only when `VITE_SENTRY_DSN`
 * is set, so a build without a DSN never downloads it and never talks to Sentry. Reports are render errors (error
 * boundary) and API failures with status 0 (network) or ≥ 500 (QueryCache / MutationCache); 4xx `ApiError`s are never
 * sent. Every event goes through the shared telemetry redaction; the user is the staff `{id}` only; no tracing. The
 * admin surface has no tenant, so only `surface` and `request_id` tags are set.
 */

type SentryModule = typeof SentryReact;

export interface SentryEnv {
  VITE_SENTRY_DSN?: string;
  VITE_SENTRY_ENVIRONMENT?: string;
  VITE_APP_RELEASE?: string;
  MODE?: string;
}

export const SENTRY_SURFACE = 'super_admin';

let sdk: SentryModule | null = null;
let userId: string | null = null;
/** Reports made while the SDK chunk is still loading; flushed after init, capped. */
let queued: Array<(s: SentryModule) => void> = [];
const MAX_QUEUED = 10;

/** The configured DSN, trimmed; '' = Sentry disabled. */
export function sentryDsn(env: SentryEnv = import.meta.env): string {
  return (env.VITE_SENTRY_DSN ?? '').trim();
}

/** 1–499 = a client error the API answered on purpose; never reported (P9A-9). */
function isExpectedApiError(error: unknown): boolean {
  return error instanceof ApiError && error.status > 0 && error.status < 500;
}

/** API errors worth a report: network failures (status 0) and server errors (≥ 500). */
export function isReportableApiError(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 0 || error.status >= 500);
}

const SAFE_TAGS = new Set(['surface', 'request_id']);

function scrubUrl(url: string | undefined): string | undefined {
  return url === undefined ? undefined : redactText(url);
}

/** No console breadcrumbs, no request/response bodies; URLs through `redactText` (§3.4). */
export function scrubBreadcrumb(crumb: Breadcrumb, _hint?: BreadcrumbHint): Breadcrumb | null {
  if (crumb.category === 'console') return null;
  const out: Breadcrumb = { ...crumb };
  if (out.message) out.message = redactText(out.message);
  if (out.data) {
    if (out.category === 'fetch' || out.category === 'xhr') {
      const { method, status_code, url } = out.data as { method?: unknown; status_code?: unknown; url?: unknown };
      out.data = { method, status_code, url: typeof url === 'string' ? scrubUrl(url) : undefined };
    } else {
      out.data = redactForTelemetry(out.data);
    }
  }
  return out;
}

/**
 * `beforeSend`: drop expected API errors, strip the request down to method + redacted URL, keep only the user id, tag
 * `request_id`, and run every free-text field through the shared redaction (P9A-8).
 */
export function scrubEvent(event: ErrorEvent, hint?: EventHint): ErrorEvent | null {
  const original = hint?.originalException;
  if (isExpectedApiError(original)) return null;

  const e: ErrorEvent = { ...event };
  if (e.message) e.message = redactText(e.message);
  if (e.logentry) e.logentry = redactForTelemetry(e.logentry);
  if (e.exception?.values) {
    e.exception = { ...e.exception, values: e.exception.values.map((v) => ({ ...v, value: v.value === undefined ? undefined : redactText(v.value) })) };
  }
  if (e.request) e.request = { method: e.request.method, url: scrubUrl(e.request.url) };
  if (e.extra) e.extra = redactForTelemetry(e.extra);
  if (e.contexts) e.contexts = redactForTelemetry(e.contexts);
  if (e.breadcrumbs) e.breadcrumbs = e.breadcrumbs.map((b) => scrubBreadcrumb(b)).filter((b): b is Breadcrumb => b !== null);

  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(e.tags ?? {})) {
    if (v === undefined || v === null) continue;
    tags[k] = SAFE_TAGS.has(k) ? String(v) : redactText(String(v));
  }
  tags.surface = SENTRY_SURFACE;
  if (original instanceof ApiError && original.requestId) tags.request_id = original.requestId;
  e.tags = tags;

  const id = userId ?? (e.user?.id !== undefined ? String(e.user.id) : undefined);
  e.user = id ? { id } : undefined;
  return e;
}

/**
 * P9A-9 `sendDefaultPii: false`. SDK v11 removed that flag; `dataCollection` is its replacement and is set to collect
 * nothing optional: no automatic user info, cookies, headers, bodies, query params or frame variables.
 */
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
} as const satisfies NonNullable<BrowserOptions['dataCollection']>;

/** Integrations removed from the defaults: console breadcrumbs (§3.4 "no console"). */
export const DROPPED_INTEGRATIONS: readonly string[] = ['Console'];

/** The SDK options (exported for tests). P9A-9: no PII, no tracing, release = git SHA, environment from env. */
export function buildSentryOptions(env: SentryEnv): BrowserOptions {
  return {
    dsn: sentryDsn(env),
    environment: env.VITE_SENTRY_ENVIRONMENT?.trim() || env.MODE || 'production',
    release: env.VITE_APP_RELEASE?.trim() || undefined,
    dataCollection: { ...NO_PII_DATA_COLLECTION, httpBodies: [] },
    tracesSampleRate: 0,
    tracePropagationTargets: [],
    maxBreadcrumbs: 50,
    initialScope: { tags: { surface: SENTRY_SURFACE } },
    beforeSend: (event, hint) => scrubEvent(event, hint),
    beforeBreadcrumb: (crumb, hint) => scrubBreadcrumb(crumb, hint),
  };
}

export interface InitSentryOptions {
  env?: SentryEnv;
  /** Test seam; defaults to the lazy `@sentry/react` chunk. */
  load?: () => Promise<SentryModule>;
}

/** Initialise Sentry when a DSN is configured. Without one nothing is imported and nothing is sent. */
export async function initSentry({ env = import.meta.env, load }: InitSentryOptions = {}): Promise<boolean> {
  if (!sentryDsn(env) || sdk) return Boolean(sdk);
  const mod = await (load ?? (() => import('@sentry/react')))();
  mod.init({ ...buildSentryOptions(env), integrations: (defaults) => defaults.filter((i) => !DROPPED_INTEGRATIONS.includes(i.name)) });
  sdk = mod;
  if (userId) mod.setUser({ id: userId });
  const pending = queued;
  queued = [];
  for (const report of pending) report(mod);
  return true;
}

function withSdk(report: (s: SentryModule) => void, env: SentryEnv = import.meta.env) {
  if (sdk) report(sdk);
  else if (sentryDsn(env) && queued.length < MAX_QUEUED) queued.push(report);
}

/** Error boundary hook: a render error with its component stack. */
export function reportRenderError(error: unknown, componentStack?: string | null) {
  withSdk((s) => s.captureException(error, { tags: { kind: 'render' }, contexts: componentStack ? { react: { componentStack } } : undefined }));
}

/** QueryCache / MutationCache hook: only network failures and 5xx reach Sentry. */
export function reportApiFailure(error: unknown, source: 'query' | 'mutation' = 'query') {
  if (!isReportableApiError(error)) return;
  withSdk((s) => s.captureException(error, { tags: { kind: `api_${source}`, ...(error.requestId ? { request_id: error.requestId } : {}) } }));
}

/** Signed-in staff id (Sentry user = `{id}` only); null on sign-out. */
export function setSentryUser(id: string | null) {
  userId = id;
  sdk?.setUser(id ? { id } : null);
}

/** Test helper: forget the loaded SDK, the user and the queue. */
export function resetSentryForTests() {
  sdk = null;
  userId = null;
  queued = [];
}
