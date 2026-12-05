import { SharedCacheUnavailable, withTimeout, type CacheTransport, type Command, type ExecOptions } from '@/lib/shared-cache/transport';

/**
 * In-memory stand-in for the cache Redis: only the commands lib/shared-cache/store.ts sends, with RESP2-shaped replies
 * (strings, integers, arrays, null). One instance = one Redis; several transports may share it (several replicas).
 */
export class FakeRedis {
  strings = new Map<string, { value: string; expiresAtMs: number | null }>();
  zsets = new Map<string, Map<string, number>>();
  /** Redis clock in µs; every TIME call advances it by 1 µs unless `freezeTime`. */
  timeUs = 1_800_000_000_000_000;
  freezeTime = false;
  /** When true every command fails like an unreachable server. */
  down = false;
  /** When true commands never answer (the transport's timeout must fire). */
  hang = false;
  /** Delay before every pipeline is answered (a slow, not down, Redis). */
  latencyMs = 0;
  commands: string[][] = [];

  ttlSeconds(key: string): number {
    if (this.zsets.has(key)) return -1;
    const s = this.strings.get(key);
    if (!s) return -2;
    return s.expiresAtMs === null ? -1 : Math.ceil((s.expiresAtMs - this.timeUs / 1000) / 1000);
  }

  keys(): string[] {
    return [...this.strings.keys(), ...this.zsets.keys()];
  }

  run(cmd: readonly string[]): unknown {
    this.commands.push([...cmd]);
    const [name, ...a] = cmd;
    switch (name!.toUpperCase()) {
      case 'TIME': {
        if (!this.freezeTime) this.timeUs += 1;
        return [String(Math.floor(this.timeUs / 1_000_000)), String(this.timeUs % 1_000_000)];
      }
      case 'GET': {
        const s = this.strings.get(a[0]!);
        if (!s) return null;
        if (s.expiresAtMs !== null && s.expiresAtMs <= this.timeUs / 1000) {
          this.strings.delete(a[0]!);
          return null;
        }
        return s.value;
      }
      case 'SET': {
        const [key, value, ex, seconds] = a;
        if (ex !== 'EX' || !/^\d+$/.test(seconds ?? '')) throw new Error('ERR syntax');
        this.strings.set(key!, { value: value!, expiresAtMs: this.timeUs / 1000 + Number(seconds) * 1000 });
        return 'OK';
      }
      case 'UNLINK': {
        let n = 0;
        for (const key of a) if (this.strings.delete(key) || this.zsets.delete(key)) n += 1;
        return n;
      }
      case 'ZADD': {
        const [key, ...rest] = a;
        let gt = false;
        while (rest[0] === 'GT') {
          gt = true;
          rest.shift();
        }
        const z = this.zsets.get(key!) ?? new Map<string, number>();
        let added = 0;
        for (let i = 0; i < rest.length; i += 2) {
          const score = Number(rest[i]);
          const member = rest[i + 1]!;
          const cur = z.get(member);
          if (cur === undefined) added += 1;
          if (cur === undefined || !gt || score > cur) z.set(member, score);
        }
        this.zsets.set(key!, z);
        return added;
      }
      case 'ZMSCORE': {
        const [key, ...members] = a;
        const z = this.zsets.get(key!);
        return members.map((m) => (z?.has(m) ? String(z.get(m)) : null));
      }
      case 'ZSCORE': {
        const z = this.zsets.get(a[0]!);
        return z?.has(a[1]!) ? String(z.get(a[1]!)) : null;
      }
      case 'ZRANGE': {
        const z = this.zsets.get(a[0]!);
        if (!z) return [];
        return [...z].sort((x, y) => x[1] - y[1]).flatMap(([m, s]) => [m, String(s)]);
      }
      case 'ZREMRANGEBYSCORE': {
        const z = this.zsets.get(a[0]!);
        if (!z) return 0;
        const max = a[2]!.startsWith('(') ? Number(a[2]!.slice(1)) : Number(a[2]);
        let n = 0;
        for (const [m, s] of z) if (s < max) n += Number(z.delete(m));
        return n;
      }
      case 'SCAN': {
        const pattern = a[2]!;
        const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
        return ['0', this.keys().filter((k) => k.startsWith(prefix))];
      }
      default:
        throw new Error(`ERR unknown command ${name}`);
    }
  }

  /** A transport onto this Redis with the real timeout wrapper (default 250 ms like production). */
  transport(timeoutMs = 250): CacheTransport {
    return {
      exec: (commands: readonly Command[], _options?: ExecOptions) => {
        const work = (async () => {
          if (this.hang) await new Promise(() => undefined);
          if (this.down) throw new SharedCacheUnavailable();
          if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
          await Promise.resolve();
          return commands.map((c) => this.run(c));
        })();
        return withTimeout(work, timeoutMs);
      },
    };
  }
}
