/**
 * PHASE-9C §4.1 (S384): explicit, per-kind encoding of Next 16.4.6 cache values for Redis.
 *
 * The shapes mirror `IncrementalCacheValue` in next/dist/server/response-cache/types.d.ts. Every Buffer is base64 and
 * every Map is a list of pairs, under fixed field names; decoding re-validates each field and rebuilds the exact Next
 * shape. Nothing is evaluated: plain `JSON.parse` plus type checks, objects rebuilt with `Object.fromEntries` (a
 * `__proto__` key stays a plain own property). Unknown versions, kinds or field types decode to null (a cache miss).
 */

export type HeaderValue = string | number | string[];
export type OutgoingHeaders = Record<string, HeaderValue | undefined>;

export interface CachedFetchValue {
  kind: 'FETCH';
  data: { headers: Record<string, string>; body: string; url: string; status?: number };
  tags?: string[];
  revalidate: number;
}
export interface CachedAppPageValue {
  kind: 'APP_PAGE';
  html: string;
  rscData: Buffer | undefined;
  status: number | undefined;
  postponed: string | undefined;
  headers: OutgoingHeaders | undefined;
  segmentData: Map<string, Buffer> | undefined;
}
export interface CachedRouteValue {
  kind: 'APP_ROUTE';
  body: Buffer;
  status: number;
  headers: OutgoingHeaders;
}
export interface CachedPagesValue {
  kind: 'PAGES';
  html: string;
  pageData: unknown;
  status: number | undefined;
  headers: OutgoingHeaders | undefined;
}
export interface CachedRedirectValue {
  kind: 'REDIRECT';
  props: unknown;
}
export interface CachedImageValue {
  kind: 'IMAGE';
  etag: string;
  upstreamEtag: string;
  buffer: Buffer;
  extension: string;
  revalidate?: number;
  isMiss?: boolean;
  isStale?: boolean;
}
export type CacheValue = CachedFetchValue | CachedAppPageValue | CachedRouteValue | CachedPagesValue | CachedRedirectValue | CachedImageValue;
export type CacheValueKind = CacheValue['kind'];

/** Next's `CacheControl` (next/dist/server/lib/cache-control.d.ts). */
export interface CacheControl {
  revalidate: number | false;
  expire: number | undefined;
}

export interface StoredEntry {
  /** Redis `TIME` (µs) of the cache lookup that preceded the render/fetch that produced this value. */
  startUs: number;
  /** Explicit tags stored with the entry (fetch `next.tags`, or a page's `x-next-cache-tags`). */
  tags: string[];
  cacheControl: CacheControl | undefined;
  value: CacheValue;
}

const VERSION = 1;

// ---------- encoding ----------

const b64 = (buf: Uint8Array): string => Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('base64');

function encodeValue(value: CacheValue): Record<string, unknown> | null {
  switch (value.kind) {
    case 'FETCH':
      return { k: 'FETCH', data: value.data, tags: value.tags ?? null, revalidate: value.revalidate };
    case 'APP_PAGE':
      return {
        k: 'APP_PAGE',
        html: value.html,
        rsc: value.rscData ? b64(value.rscData) : null,
        status: value.status ?? null,
        postponed: value.postponed ?? null,
        headers: value.headers ?? null,
        seg: value.segmentData ? [...value.segmentData].map(([path, buf]) => [path, b64(buf)]) : null,
      };
    case 'APP_ROUTE':
      return { k: 'APP_ROUTE', body: b64(value.body), status: value.status, headers: value.headers };
    case 'PAGES':
      return { k: 'PAGES', html: value.html, pageData: value.pageData, status: value.status ?? null, headers: value.headers ?? null };
    case 'REDIRECT':
      return { k: 'REDIRECT', props: value.props };
    case 'IMAGE':
      return {
        k: 'IMAGE',
        etag: value.etag,
        upstreamEtag: value.upstreamEtag,
        buffer: b64(value.buffer),
        extension: value.extension,
        revalidate: value.revalidate ?? null,
        isMiss: value.isMiss ?? null,
        isStale: value.isStale ?? null,
      };
    default:
      return null;
  }
}

/** The stored string for one entry, or null when the value kind is unknown. */
export function encodeEntry(entry: StoredEntry): string | null {
  const d = encodeValue(entry.value);
  if (!d) return null;
  const c = entry.cacheControl ? { r: entry.cacheControl.revalidate, e: entry.cacheControl.expire ?? null } : null;
  return JSON.stringify({ v: VERSION, s: entry.startUs, t: entry.tags, c, d });
}

// ---------- decoding ----------

class Corrupt extends Error {}
const fail = (): never => {
  throw new Corrupt();
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : fail());
const str = (v: unknown): string => (typeof v === 'string' ? v : fail());
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : fail());
const optStr = (v: unknown): string | undefined => (v === null ? undefined : str(v));
const optNum = (v: unknown): number | undefined => (v === null ? undefined : num(v));
const optBool = (v: unknown): boolean | undefined => (v === null ? undefined : typeof v === 'boolean' ? v : fail());
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : fail());

const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Strict base64 (Node's decoder silently skips bad characters, which would hide corruption). */
const buf = (v: unknown): Buffer => (typeof v === 'string' && B64_RE.test(v) ? Buffer.from(v, 'base64') : fail());

function headers(v: unknown): OutgoingHeaders {
  const entries = Object.entries(obj(v)).map(([name, value]): [string, HeaderValue] => {
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return [name, value];
    return [name, strList(value)];
  });
  return Object.fromEntries(entries);
}

function stringRecord(v: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(obj(v)).map(([name, value]) => [name, str(value)]));
}

function decodeValue(d: Obj): CacheValue {
  switch (d.k) {
    case 'FETCH': {
      const data = obj(d.data);
      const status = data.status === undefined ? undefined : num(data.status);
      const out: CachedFetchValue = {
        kind: 'FETCH',
        data: { headers: stringRecord(data.headers), body: str(data.body), url: str(data.url), ...(status === undefined ? {} : { status }) },
        revalidate: num(d.revalidate),
      };
      if (d.tags !== null) out.tags = strList(d.tags);
      return out;
    }
    case 'APP_PAGE': {
      let segmentData: Map<string, Buffer> | undefined;
      if (d.seg !== null) {
        if (!Array.isArray(d.seg)) fail();
        segmentData = new Map(
          (d.seg as unknown[]).map((pair): [string, Buffer] => (Array.isArray(pair) && pair.length === 2 ? [str(pair[0]), buf(pair[1])] : fail())),
        );
      }
      return {
        kind: 'APP_PAGE',
        html: str(d.html),
        rscData: d.rsc === null ? undefined : buf(d.rsc),
        status: optNum(d.status),
        postponed: optStr(d.postponed),
        headers: d.headers === null ? undefined : headers(d.headers),
        segmentData,
      };
    }
    case 'APP_ROUTE':
      return { kind: 'APP_ROUTE', body: buf(d.body), status: num(d.status), headers: headers(d.headers) };
    case 'PAGES':
      return {
        kind: 'PAGES',
        html: str(d.html),
        pageData: d.pageData,
        status: optNum(d.status),
        headers: d.headers === null ? undefined : headers(d.headers),
      };
    case 'REDIRECT':
      return { kind: 'REDIRECT', props: d.props };
    case 'IMAGE': {
      const out: CachedImageValue = {
        kind: 'IMAGE',
        etag: str(d.etag),
        upstreamEtag: str(d.upstreamEtag),
        buffer: buf(d.buffer),
        extension: str(d.extension),
      };
      const revalidate = optNum(d.revalidate);
      const isMiss = optBool(d.isMiss);
      const isStale = optBool(d.isStale);
      if (revalidate !== undefined) out.revalidate = revalidate;
      if (isMiss !== undefined) out.isMiss = isMiss;
      if (isStale !== undefined) out.isStale = isStale;
      return out;
    }
    default:
      return fail();
  }
}

function decodeCacheControl(c: unknown): CacheControl | undefined {
  if (c === null) return undefined;
  const o = obj(c);
  const revalidate = o.r === false ? false : num(o.r);
  return { revalidate, expire: optNum(o.e) };
}

/** Decode a stored string; null for anything that is not exactly what `encodeEntry` writes. */
export function decodeEntry(raw: string | null | undefined): StoredEntry | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = obj(JSON.parse(raw));
    if (parsed.v !== VERSION) return null;
    return {
      startUs: num(parsed.s),
      tags: strList(parsed.t),
      cacheControl: decodeCacheControl(parsed.c),
      value: decodeValue(obj(parsed.d)),
    };
  } catch {
    return null;
  }
}
