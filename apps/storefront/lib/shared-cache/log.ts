/**
 * PHASE-9C §4.1 (S387): shared-cache problems are logged as one JSON line (same envelope as lib/logger.ts) at most once
 * a minute per event. Lines carry fixed codes only: never the Redis URL or password, a cache key, a tag, a host or an
 * error message (driver messages can contain the address). lib/logger.ts is not imported because this file is also
 * loaded natively by Node as Next's cacheHandler, outside the bundler.
 */

export type CacheOp = 'get' | 'set' | 'invalidate' | 'connect' | 'prune' | 'config';
export type CacheProblem = 'timeout' | 'unavailable' | 'error' | 'corrupt' | 'oversized' | 'build_id' | 'not_registered';

export const LOG_INTERVAL_MS = 60_000;

export type LogSink = (line: string) => void;

export interface CacheLogger {
  problem(op: CacheOp, reason: CacheProblem): void;
}

export function createCacheLogger(sink: LogSink = (line) => console.log(line), now: () => number = Date.now): CacheLogger {
  const last = new Map<string, { at: number; suppressed: number }>();
  return {
    problem(op, reason) {
      const event = `${op}:${reason}`;
      const t = now();
      const seen = last.get(event);
      if (seen && t - seen.at < LOG_INTERVAL_MS) {
        seen.suppressed += 1;
        return;
      }
      last.set(event, { at: t, suppressed: 0 });
      const record = {
        time: new Date(t).toISOString(),
        level: reason === 'corrupt' || reason === 'oversized' ? 'warn' : 'error',
        msg: 'storefront shared cache problem',
        event: 'shared_cache_problem',
        op,
        reason,
        suppressed: seen?.suppressed ?? 0,
      };
      try {
        sink(JSON.stringify(record));
      } catch {
        /* logging must never break a request */
      }
    },
  };
}

/** Fixed reason for a thrown error. Only the error's class name is read, never its message. */
export function classifyError(error: unknown): CacheProblem {
  const name = error instanceof Error ? error.name : '';
  if (name === 'SharedCacheTimeout') return 'timeout';
  if (/Unavailable|Closed|Offline|Socket|Connection|Reconnect|Disconnect|Timeout/i.test(name)) return 'unavailable';
  if (error instanceof Error && 'code' in error && /^E[A-Z]+$/.test(String((error as { code?: unknown }).code))) return 'unavailable';
  return 'error';
}
