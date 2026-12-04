import { NextResponse, type NextRequest } from 'next/server';
import { apiFetch } from '@/lib/api-call';
import { CSP_REPORT_MAX_BYTES, cspReportContentType, isForwardableReport, readCapped } from '@/lib/csp-report';
import { serverEnv } from '@/lib/env';
import { NO_STORE, routeCtx } from '@/lib/inbox-route';

export const dynamic = 'force-dynamic';

const done = (status = 204) => new NextResponse(null, { status, headers: NO_STORE });

/**
 * `POST /api/csp-report` (PHASE-9D §2.1, §2.5; S391). Browsers send CSP violation reports here from the sampled
 * responses (`report-uri` / `report-to csp`). Accepts `application/csp-report`, `application/reports+json` and
 * `application/json` up to 16 KB (read with a cap) and forwards the body unchanged to the API
 * `POST /storefront/csp-reports` with the storefront key, the shop host and the client IP, like every storefront call.
 * Always 204 (bad type, bad shape, unknown host, API error, timeout) except 413 over 16 KB, so the route is no oracle.
 * The body is never logged; only the API's status is, and only when unexpected.
 */
export async function POST(req: NextRequest) {
  const len = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(len) && len > CSP_REPORT_MAX_BYTES) return done(413);
  const read = await readCapped(req.body);
  if (!read.ok) return done(read.reason === 'too_large' ? 413 : 204);

  const type = cspReportContentType(req.headers.get('content-type'));
  const ctx = routeCtx(req);
  const apiKey = serverEnv.apiKey;
  if (!type || !ctx || !apiKey || !isForwardableReport(read.text)) return done();

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': type,
    'X-Storefront-Host': ctx.host,
    'X-Storefront-Key': apiKey,
  };
  if (ctx.clientIp) headers['X-Storefront-Client-Ip'] = ctx.clientIp;
  try {
    const res = await apiFetch(
      `${serverEnv.apiUrl}/api/v1/storefront/csp-reports`,
      { method: 'POST', headers, body: read.text, cache: 'no-store', signal: AbortSignal.timeout(3000) },
      { host: ctx.host },
    );
    if (!res.ok && res.status !== 404 && res.status !== 413 && res.status !== 429) console.warn(`[storefront] csp report: API answered ${res.status}`);
  } catch (err) {
    console.warn(`[storefront] csp report failed: ${(err as Error).name}`);
  }
  return done();
}
