import { redactForTelemetry, redactText } from '@storeplix/types';
import { acceptRequestId } from './request-id';

/**
 * PHASE-9A §3.2 (P9A-3, P9A-8): one JSON object per line on stdout, shipped to Loki by Alloy. Fields: `time`, `level`,
 * `msg`, `request_id`, `host`, `path`, `store_id` (when known), `status`, `duration_ms`, plus event-specific fields.
 * Every value passes through the shared `redactForTelemetry` (secret keys, tokens, card numbers, BD mobiles) and page
 * paths lose their query string and per-shopper tokens. Never log headers or bodies.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogFields {
  request_id?: string | null;
  host?: string | null;
  path?: string | null;
  store_id?: string | null;
  status?: number;
  duration_ms?: number;
  [key: string]: unknown;
}

/** Pages whose first path segment after the prefix is a per-shopper secret (payment link, unsubscribe, restore, inbox). */
const TOKEN_PATH = /^\/(pay|u|r|m)\/[^/]+/;

/** A page or API path safe to log: no query or fragment, per-shopper link tokens replaced, length capped. */
export function safePath(path: string): string {
  const bare = path.split(/[?#]/, 1)[0] ?? '';
  return redactText(bare.replace(TOKEN_PATH, (_m, prefix: string) => `/${prefix}/{token}`)).slice(0, 256);
}

/** Fixed segments of `/api/v1/...` storefront API paths; anything else becomes `{param}`. */
const STATIC_SEGMENTS = new Set([
  'api', 'v1', 'storefront', 'geo', 'bd', 'config', 'pages', 'products', 'categories', 'availability', 'cart', 'carts',
  'items', 'contact', 'coupon', 'shipping-options', 'recover', 'checkout', 'otp', 'orders', 'access', 'confirmation',
  'pay', 'track', 'messages', 'seen', 'payment-links', 'payments', 'result', 'unsubscribe', 'inbox', 'session',
  'sessions', 'resend', 'verify', 'attachments', 'links', 'tracking', 'events',
]);

/** `https://api/api/v1/storefront/products/blue-shirt?x=1` → `/api/v1/storefront/products/{param}`. */
export function apiPathTemplate(url: string): string {
  let path: string;
  try {
    path = new URL(url, 'http://placeholder').pathname;
  } catch {
    return '{unparseable}';
  }
  return (
    path
      .split('/')
      .map((seg, i) => (i === 0 || seg === '' || STATIC_SEGMENTS.has(seg) ? seg : '{param}'))
      .join('/') || '/'
  );
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function minLevel(): number {
  const v = (process.env.STOREFRONT_LOG_LEVEL ?? '').toLowerCase() as LogLevel;
  return LEVELS[v] ?? LEVELS.info;
}

/** The JSON line for one record (exported for tests). Nullish fields are omitted. */
export function formatLogLine(level: LogLevel, msg: string, fields: LogFields = {}, now: Date = new Date()): string {
  const record: Record<string, unknown> = { time: now.toISOString(), level, msg: redactText(msg) };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || key === 'time' || key === 'level' || key === 'msg') continue;
    record[key] = key === 'path' && typeof value === 'string' ? safePath(value) : value;
  }
  let line: string;
  try {
    // request_id is pattern-validated and must survive intact (phone masking could hit a digit run inside a ULID).
    const { request_id: rawId, ...rest } = record;
    const requestId = typeof rawId === 'string' ? acceptRequestId(rawId) : null;
    line = JSON.stringify(requestId === null ? redactForTelemetry(rest) : { ...redactForTelemetry(rest), request_id: requestId });
  } catch {
    line = JSON.stringify({ time: record.time, level, msg: record.msg, log_error: 'unserializable_fields' });
  }
  return line;
}

type Sink = (line: string) => void;
// console.log writes to stdout in Node; stays usable in every Next runtime.
let sink: Sink = (line) => console.log(line);

/** Test seam: capture lines instead of printing them. Returns the previous sink. */
export function setLogSink(next: Sink): Sink {
  const prev = sink;
  sink = next;
  return prev;
}

function write(level: LogLevel, msg: string, fields?: LogFields) {
  if (LEVELS[level] < minLevel()) return;
  try {
    sink(formatLogLine(level, msg, fields));
  } catch {
    /* logging must never break a render */
  }
}

export const logger = {
  debug: (msg: string, fields?: LogFields) => write('debug', msg, fields),
  info: (msg: string, fields?: LogFields) => write('info', msg, fields),
  warn: (msg: string, fields?: LogFields) => write('warn', msg, fields),
  error: (msg: string, fields?: LogFields) => write('error', msg, fields),
};
