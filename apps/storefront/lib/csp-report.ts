import { CSP_LIMITS } from '@storeplix/types';
import { z } from './zod';

/**
 * `POST /api/csp-report` body checks (PHASE-9D §2.1, §2.5). Pure. The storefront only gates size, type and shape; the
 * API does the real parsing, field dropping and grouping. The body is never logged.
 */
export const CSP_REPORT_MAX_BYTES = CSP_LIMITS.bodyMaxBytes;
export const CSP_REPORT_MAX_ITEMS = CSP_LIMITS.reportsPerBody;

export const CSP_REPORT_CONTENT_TYPES = ['application/csp-report', 'application/reports+json', 'application/json'] as const;
export type CspReportContentType = (typeof CSP_REPORT_CONTENT_TYPES)[number];

/** The media type without parameters when it is one we accept, else null. */
export function cspReportContentType(header: string | null): CspReportContentType | null {
  const base = header?.split(';')[0]?.trim().toLowerCase();
  return (CSP_REPORT_CONTENT_TYPES as readonly string[]).includes(base ?? '') ? (base as CspReportContentType) : null;
}

const Legacy = z.object({ 'csp-report': z.record(z.string(), z.unknown()) });
const ReportingItem = z.object({ type: z.string().max(64), body: z.record(z.string(), z.unknown()).optional() });
const Reporting = z.array(ReportingItem).min(1).max(CSP_REPORT_MAX_ITEMS);

/**
 * True when the text is a legacy `{"csp-report": {…}}` object or a Reporting API array (1–20 objects with a `type`)
 * containing at least one `csp-violation`. Anything else is answered 204 and never forwarded.
 */
export function isForwardableReport(raw: string): boolean {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return false;
  }
  if (Legacy.safeParse(body).success) return true;
  const items = Reporting.safeParse(body);
  return items.success && items.data.some((i) => i.type === 'csp-violation');
}

export type CappedRead = { ok: true; text: string } | { ok: false; reason: 'too_large' | 'unreadable' };

/** Read at most `max` bytes of a body stream; stops (and cancels) as soon as the cap is passed. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number = CSP_REPORT_MAX_BYTES): Promise<CappedRead> {
  if (!body) return { ok: true, text: '' };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(all) };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}
