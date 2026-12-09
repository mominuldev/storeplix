import { createClient } from '@redis/client';
import { OP_TIMEOUT_MS } from './config.ts';
import { classifyError, type CacheLogger } from './log.ts';

/**
 * PHASE-9C §4.1: the one Redis connection a storefront process uses for the shared cache.
 * - Lazy: nothing connects until the first cache operation (a `next build` never opens Redis).
 * - No offline queue (`disableOfflineQueue`) and a bounded command queue: while Redis is down every operation fails at
 *   once and the caller treats it as a miss; nothing piles up in memory.
 * - Bounded reconnect backoff (100 ms doubling, max 5 s) and a hard per-operation timeout (250 ms, connect included).
 * - RESP2 so replies are plain strings, numbers and arrays.
 */

export type Command = readonly string[];

export interface ExecOptions {
  /** Wait (inside the same timeout) for a connection that is still being established. Reads never wait. */
  waitForConnection?: boolean;
}

export interface CacheTransport {
  /** Commands are pipelined on one connection and run in order. Rejects on any error reply, when Redis is unreachable, or on timeout. */
  exec(commands: readonly Command[], options?: ExecOptions): Promise<unknown[]>;
}

export class SharedCacheTimeout extends Error {
  constructor() {
    super('shared cache operation timed out');
    this.name = 'SharedCacheTimeout';
  }
}

export class SharedCacheUnavailable extends Error {
  constructor() {
    super('shared cache not connected');
    this.name = 'SharedCacheUnavailable';
  }
}

/** Race `work` against a timer; a late rejection of `work` is swallowed so it can't become an unhandled rejection. */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new SharedCacheTimeout()), ms);
  });
  work.catch(() => undefined);
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const RETRY_CREATE_AFTER_MS = 1_000;

function makeClient(url: string) {
  return createClient({
    url,
    RESP: 2,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 1_000,
    socket: {
      connectTimeout: 2_000,
      reconnectStrategy: (retries: number) => Math.min(100 * 2 ** Math.min(retries, 6), 5_000),
    },
  });
}
type Client = ReturnType<typeof makeClient>;

export function createRedisTransport(url: string, log: CacheLogger, timeoutMs: number = OP_TIMEOUT_MS): CacheTransport {
  let client: Client | null = null;
  let failedAt = 0;

  function current(): Client | null {
    if (client) return client;
    if (Date.now() - failedAt < RETRY_CREATE_AFTER_MS) return null;
    const created = makeClient(url);
    created.on('error', (error: unknown) => log.problem('connect', classifyError(error)));
    client = created;
    created.connect().catch((error: unknown) => {
      log.problem('connect', classifyError(error));
      if (client === created) {
        client = null;
        failedAt = Date.now();
      }
      try {
        created.destroy();
      } catch {
        /* already closed */
      }
    });
    return created;
  }

  /** Poll (no event listeners to leak) until connected or the operation's deadline passes. */
  async function waitReady(c: Client, deadline: number): Promise<void> {
    while (!c.isReady) {
      if (Date.now() >= deadline) throw new SharedCacheTimeout();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  return {
    exec(commands, options = {}) {
      const deadline = Date.now() + timeoutMs;
      const run = async (): Promise<unknown[]> => {
        const c = current();
        if (!c) throw new SharedCacheUnavailable();
        if (!c.isReady) {
          if (!options.waitForConnection) throw new SharedCacheUnavailable();
          await waitReady(c, deadline);
        }
        return Promise.all(commands.map((command) => c.sendCommand([...command])));
      };
      return withTimeout(run(), timeoutMs);
    },
  };
}
