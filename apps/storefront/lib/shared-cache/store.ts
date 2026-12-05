import { createHash } from 'node:crypto';
import { KEY_PREFIX, MAX_MAX_TTL_SECONDS, validBuildId } from './config.ts';
import type { CacheTransport, Command } from './transport.ts';

/**
 * PHASE-9C §4.1: the Redis protocol of the shared cache.
 *
 * Keys
 *   spsf:{buildId}:e:{sha256(next key)}  entry, always with a TTL (`SET … EX`), so `volatile-lru` can evict it
 *   spsf:{buildId}:t:{tag}               tag marker, a ZSET, NEVER a TTL (P9C-7): members s (stale at), x (expired at),
 *                                        p (scheduled expiry), scores in Redis-`TIME` microseconds, only ever raised
 *                                        (`ZADD … GT`), so concurrent invalidations can't move a marker backwards
 *   spsf:builds                          ZSET buildId → last time (ms, the writer's clock) that build used the cache;
 *                                        no TTL. Lets an invalidation reach every build that may still hold entries
 *                                        (rolling deploys).
 *
 * Ordering uses Redis `TIME` only, never a replica clock. A lookup pipelines [register build, TIME, GET entry, markers];
 * that TIME is the entry's start if the lookup leads to a render/fetch, and is stored with the entry. An entry is a
 * miss when any of its tags (stored, explicit and implicit/soft) has x ≥ start, or p ≥ start and p ≤ now. Because the
 * build registers in the same pipeline *before* reading TIME, any invalidation whose own TIME is later than an entry's
 * start reads a registry that already contains that entry's build.
 */

export const REGISTRY_KEY = `${KEY_PREFIX}:builds`;
/** Entry TTLs are ≤ 604800 s; a build silent for that long plus a day has no entries left. */
export const RETIRE_AFTER_MS = (MAX_MAX_TTL_SECONDS + 86_400) * 1_000;

export const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex');
export const entryKey = (buildId: string, key: string): string => `${KEY_PREFIX}:${buildId}:e:${hashKey(key)}`;
export const tagKey = (buildId: string, tag: string): string => `${KEY_PREFIX}:${buildId}:t:${tag}`;

export type Verdict = 'fresh' | 'stale' | 'expired';

export interface Markers {
  s: number | null;
  x: number | null;
  p: number | null;
}

export interface Lookup {
  /** Redis TIME (µs) of this lookup: the start time of whatever render/fetch follows a miss. */
  nowUs: number;
  /** Raw stored value (null when absent). */
  raw: string | null;
  /** Markers for every tag that was asked about. */
  markers: Map<string, Markers>;
}

export interface InvalidateDurations {
  expire?: number;
}

/** A tag invalidated at or after the entry's start expires it; a passed scheduled expiry too; a stale mark only ages it. */
export function verdictFor(startUs: number, nowUs: number, tags: readonly string[], markers: ReadonlyMap<string, Markers>): Verdict {
  let stale = false;
  for (const tag of tags) {
    const m = markers.get(tag);
    if (!m) continue;
    if (m.x !== null && m.x >= startUs) return 'expired';
    if (m.p !== null && m.p >= startUs && m.p <= nowUs) return 'expired';
    if (m.s !== null && m.s >= startUs) stale = true;
  }
  return stale ? 'stale' : 'fresh';
}

class ProtocolError extends Error {
  constructor() {
    super('unexpected reply from the shared cache');
    this.name = 'SharedCacheProtocolError';
  }
}

function parseTime(reply: unknown): number {
  if (!Array.isArray(reply) || reply.length !== 2) throw new ProtocolError();
  const [sec, usec] = reply.map((v) => Number(v));
  if (!Number.isSafeInteger(sec) || !Number.isSafeInteger(usec)) throw new ProtocolError();
  return sec! * 1_000_000 + usec!;
}

function parseScore(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ProtocolError();
  return n;
}

function parseMarkers(reply: unknown): Markers {
  if (!Array.isArray(reply) || reply.length !== 3) throw new ProtocolError();
  return { s: parseScore(reply[0]), x: parseScore(reply[1]), p: parseScore(reply[2]) };
}

function expectInteger(reply: unknown): void {
  if (typeof reply !== 'number' || !Number.isInteger(reply)) throw new ProtocolError();
}

/** ZRANGE … WITHSCORES (RESP2: flat [member, score, …]) → pairs. */
function parsePairs(reply: unknown): Array<[string, number]> {
  if (!Array.isArray(reply) || reply.length % 2 !== 0) throw new ProtocolError();
  const pairs: Array<[string, number]> = [];
  for (let i = 0; i < reply.length; i += 2) pairs.push([String(reply[i]), Number(reply[i + 1])]);
  return pairs;
}

const markerCommand = (key: string): Command => ['ZMSCORE', key, 's', 'x', 'p'];

export class SharedCacheStore {
  readonly buildId: string;
  readonly #transport: CacheTransport;
  readonly #clock: () => number;

  constructor(transport: CacheTransport, buildId: string, clock: () => number = Date.now) {
    this.#transport = transport;
    this.buildId = buildId;
    this.#clock = clock;
  }

  /** One round trip: register this build, read TIME, the entry and the markers of `tags`. */
  async lookup(key: string, tags: readonly string[]): Promise<Lookup> {
    const unique = [...new Set(tags)];
    const replies = await this.#transport.exec([
      ['ZADD', REGISTRY_KEY, 'GT', String(this.#clock()), this.buildId],
      ['TIME'],
      ['GET', entryKey(this.buildId, key)],
      ...unique.map((tag) => markerCommand(tagKey(this.buildId, tag))),
    ]);
    const raw = replies[2];
    if (raw !== null && typeof raw !== 'string') throw new ProtocolError();
    const markers = new Map<string, Markers>();
    unique.forEach((tag, i) => markers.set(tag, parseMarkers(replies[3 + i])));
    return { nowUs: parseTime(replies[1]), raw, markers };
  }

  /** Markers for tags the lookup didn't know about yet (tags stored inside the entry). Second round trip only when needed. */
  async markersFor(tags: readonly string[], into: Map<string, Markers>): Promise<void> {
    const missing = [...new Set(tags)].filter((tag) => !into.has(tag));
    if (missing.length === 0) return;
    const replies = await this.#transport.exec(missing.map((tag) => markerCommand(tagKey(this.buildId, tag))));
    missing.forEach((tag, i) => into.set(tag, parseMarkers(replies[i])));
  }

  async write(key: string, encoded: string, ttlSeconds: number): Promise<void> {
    const [reply] = await this.#transport.exec([
      ['SET', entryKey(this.buildId, key), encoded, 'EX', String(Math.max(1, Math.floor(ttlSeconds)))],
      ['ZADD', REGISTRY_KEY, 'GT', String(this.#clock()), this.buildId],
    ]);
    if (reply !== 'OK') throw new ProtocolError();
  }

  async remove(key: string): Promise<void> {
    await this.#transport.exec([['UNLINK', entryKey(this.buildId, key)]]);
  }

  /**
   * Mark `tags` invalidated for every build that may still hold entries. Next's semantics
   * (next/dist/server/lib/incremental-cache/file-system-cache.js revalidateTag): no durations = expired now;
   * durations = stale now, plus expired at now + expire s when `expire` is set (`{ expire: 0 }` = expired now).
   * Resolves only when every marker write was acknowledged; any failure rejects.
   */
  async invalidate(tags: readonly string[], durations?: InvalidateDurations): Promise<void> {
    const unique = [...new Set(tags)];
    if (unique.length === 0) return;
    const [time, registry] = await this.#transport.exec(
      [['TIME'], ['ZRANGE', REGISTRY_KEY, '0', '-1', 'WITHSCORES']],
      { waitForConnection: true },
    );
    const nowUs = parseTime(time);
    const cutoff = this.#clock() - RETIRE_AFTER_MS;
    const builds = new Set<string>([this.buildId]);
    for (const [member, score] of parsePairs(registry)) {
      if (score >= cutoff && validBuildId(member) === member) builds.add(member);
    }

    const scores: string[] = [];
    if (!durations) scores.push(String(nowUs), 'x');
    else {
      scores.push(String(nowUs), 's');
      if (durations.expire !== undefined) {
        const expire = Number(durations.expire);
        if (!Number.isFinite(expire) || expire <= 0) scores.push(String(nowUs), 'x');
        else scores.push(String(nowUs + Math.round(expire * 1_000_000)), 'p');
      }
    }

    const commands: Command[] = [];
    for (const build of builds) for (const tag of unique) commands.push(['ZADD', tagKey(build, tag), 'GT', ...scores]);
    const replies = await this.#transport.exec(commands, { waitForConnection: true });
    if (replies.length !== commands.length) throw new ProtocolError();
    replies.forEach(expectInteger);
  }

  /**
   * Delete keys (markers and any leftover entries) of builds that have not used the cache for RETIRE_AFTER_MS, then
   * drop them from the registry by score (a build that came back meanwhile has a new score and is kept). Remaining
   * race, documented: a build revived in the milliseconds between the re-check and UNLINK can lose a fresh marker.
   */
  async pruneRetiredBuilds(): Promise<number> {
    const cutoff = this.#clock() - RETIRE_AFTER_MS;
    const [registry] = await this.#transport.exec([['ZRANGE', REGISTRY_KEY, '0', '-1', 'WITHSCORES']]);
    let removed = 0;
    for (const [member, score] of parsePairs(registry)) {
      if (score >= cutoff || member === this.buildId || validBuildId(member) !== member) continue;
      let cursor = '0';
      do {
        const [scan] = await this.#transport.exec([['SCAN', cursor, 'MATCH', `${KEY_PREFIX}:${member}:*`, 'COUNT', '500']]);
        if (!Array.isArray(scan) || scan.length !== 2 || !Array.isArray(scan[1])) throw new ProtocolError();
        cursor = String(scan[0]);
        const keys = (scan[1] as unknown[]).map(String);
        const [current] = await this.#transport.exec([['ZSCORE', REGISTRY_KEY, member]]);
        if (current !== null && Number(current) >= cutoff) return removed; // revived: stop
        if (keys.length > 0) {
          const [count] = await this.#transport.exec([['UNLINK', ...keys]]);
          expectInteger(count);
          removed += count as number;
        }
      } while (cursor !== '0');
    }
    await this.#transport.exec([['ZREMRANGEBYSCORE', REGISTRY_KEY, '-inf', `(${cutoff}`]]);
    return removed;
  }
}
