import 'server-only';
import { headers } from 'next/headers';
import { apiPathTemplate, logger } from './logger';
import { REQUEST_ID_HEADER_KEY, acceptRequestId, withRequestId } from './request-id';

/**
 * PHASE-9A §3.2: every server-side call to the Store Plix API goes through `apiFetch`, which forwards the request id
 * (`X-Request-Id`, see `withRequestId` for the shared-cache exception) and logs one `api.call` line when the call
 * failed (network error or 5xx) or took longer than a second. The line carries the path *template* — never ids, slugs,
 * codes or tokens from the URL, never the query, headers or body.
 */

export { apiPathTemplate };
export const SLOW_API_CALL_MS = 1000;

/** The current request's id (set by `proxy.ts`); null outside a request (build, tests, `unstable_cache`). */
export async function currentRequestId(): Promise<string | null> {
  try {
    return acceptRequestId((await headers()).get(REQUEST_ID_HEADER_KEY));
  } catch (err) {
    // Next's control-flow errors (dynamic-usage bail-out during prerender, …) carry a `digest`: let them through.
    // Anything else means there is no request scope.
    if (err && typeof err === 'object' && typeof (err as { digest?: unknown }).digest === 'string') throw err;
    return null;
  }
}

export interface ApiFetchOptions {
  /** Shop host for the log line. */
  host?: string | null;
  /** Fetch implementation (commerce mock in dev/E2E). */
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

type ApiInit = RequestInit & { next?: { tags?: string[]; revalidate?: number | false } };

export async function apiFetch(url: string, init: ApiInit, opts: ApiFetchOptions = {}): Promise<Response> {
  const requestId = await currentRequestId();
  const doFetch = opts.fetchImpl ?? fetch;
  const started = performance.now();
  const base = { request_id: requestId, host: opts.host ?? null, api_path: apiPathTemplate(url), method: init.method ?? 'GET' };
  try {
    const res = await doFetch(url, withRequestId(init, requestId));
    const duration = Math.round(performance.now() - started);
    if (res.status >= 500) logger.error('api.call', { ...base, status: res.status, duration_ms: duration, api_request_id: acceptRequestId(res.headers.get(REQUEST_ID_HEADER_KEY)) });
    else if (duration > SLOW_API_CALL_MS) logger.warn('api.call', { ...base, status: res.status, duration_ms: duration });
    return res;
  } catch (err) {
    logger.error('api.call', { ...base, status: 0, duration_ms: Math.round(performance.now() - started), error: err instanceof Error ? err.name : 'Error' });
    throw err;
  }
}
