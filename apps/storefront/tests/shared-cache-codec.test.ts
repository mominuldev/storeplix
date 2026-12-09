import { describe, expect, it } from 'vitest';
import { decodeEntry, encodeEntry, type CacheValue, type StoredEntry } from '@/lib/shared-cache/codec';

/** PHASE-9C §4.1 / S384: every Next 16.4.6 entry kind round-trips with its Buffers and Maps; bad input is a miss. */

const bytes = Buffer.from([0, 1, 127, 128, 254, 255]);
const kinds: Array<[string, CacheValue]> = [
  [
    'FETCH',
    {
      kind: 'FETCH',
      data: { headers: { 'content-type': 'application/json' }, body: Buffer.from('{"data":1}').toString('base64'), url: 'http://api/x', status: 200 },
      tags: ['store:a.localhost'],
      revalidate: 300,
    },
  ],
  ['FETCH without status/tags', { kind: 'FETCH', data: { headers: {}, body: '', url: 'http://api/x' }, revalidate: 60 }],
  [
    'APP_PAGE',
    {
      kind: 'APP_PAGE',
      html: '<html>ü</html>',
      rscData: bytes,
      status: 200,
      postponed: 'p',
      headers: { 'x-next-cache-tags': 'a,b', 'x-n': 3, 'x-list': ['1', '2'] },
      segmentData: new Map([
        ['/_tree', Buffer.from('tree')],
        ['/products/$d$slug/__PAGE__', bytes],
      ]),
    },
  ],
  ['APP_PAGE minimal', { kind: 'APP_PAGE', html: '', rscData: undefined, status: undefined, postponed: undefined, headers: undefined, segmentData: undefined }],
  ['APP_ROUTE', { kind: 'APP_ROUTE', body: bytes, status: 201, headers: { 'content-type': 'text/plain' } }],
  ['PAGES', { kind: 'PAGES', html: '<p/>', pageData: { pageProps: { a: [1, { b: null }] } }, status: 200, headers: undefined }],
  ['REDIRECT', { kind: 'REDIRECT', props: { destination: '/x', permanent: false } }],
  ['IMAGE', { kind: 'IMAGE', etag: 'e', upstreamEtag: 'u', buffer: bytes, extension: 'webp', revalidate: 60, isMiss: false, isStale: true }],
];

const entry = (value: CacheValue): StoredEntry => ({
  startUs: 1_800_000_000_000_123,
  tags: ['store:a.localhost', '_N_T_/layout'],
  cacheControl: { revalidate: 300, expire: 3_600 },
  value,
});

describe('shared cache codec', () => {
  it.each(kinds)('round-trips %s exactly (Buffers stay Buffers, Maps stay Maps)', (_name, value) => {
    const decoded = decodeEntry(encodeEntry(entry(value)));
    expect(decoded).toEqual(entry(value));
    if (value.kind === 'APP_PAGE' && value.segmentData) {
      expect(decoded?.value.kind === 'APP_PAGE' && decoded.value.segmentData).toBeInstanceOf(Map);
      const seg = decoded?.value.kind === 'APP_PAGE' ? decoded.value.segmentData?.get('/products/$d$slug/__PAGE__') : undefined;
      expect(Buffer.isBuffer(seg)).toBe(true);
      expect(seg?.equals(bytes)).toBe(true);
    }
    if (value.kind === 'APP_ROUTE') expect(decoded?.value.kind === 'APP_ROUTE' && Buffer.isBuffer(decoded.value.body)).toBe(true);
  });

  it('keeps revalidate:false and a missing cache control', () => {
    const v = kinds[0]![1];
    expect(decodeEntry(encodeEntry({ ...entry(v), cacheControl: { revalidate: false, expire: undefined } }))?.cacheControl).toEqual({ revalidate: false, expire: undefined });
    expect(decodeEntry(encodeEntry({ ...entry(v), cacheControl: undefined }))?.cacheControl).toBeUndefined();
  });

  it('refuses an unknown value kind on encode', () => {
    expect(encodeEntry(entry({ kind: 'SOMETHING' } as unknown as CacheValue))).toBeNull();
  });

  type Raw = { v?: unknown; s?: unknown; t?: unknown; c?: unknown; d: Record<string, unknown> };
  const good = JSON.parse(encodeEntry(entry(kinds[2]![1]))!) as Raw;
  const mutate = (fn: (o: Raw) => void) => {
    const o = structuredClone(good);
    fn(o);
    return JSON.stringify(o);
  };

  it.each([
    ['null', null],
    ['not JSON', '{oops'],
    ['an array', '[]'],
    ['another version', mutate((o) => (o.v = 2))],
    ['a missing start', mutate((o) => delete o.s)],
    ['a non-string tag', mutate((o) => (o.t = [1]))],
    ['an unknown kind', mutate((o) => (o.d.k = 'EVIL'))],
    ['bad base64', mutate((o) => (o.d.rsc = 'not*base64!'))],
    ['base64 with bad padding', mutate((o) => (o.d.rsc = 'AAA'))],
    ['a segment that is not a pair', mutate((o) => (o.d.seg = [['only-one']]))],
    ['segments that are not a list', mutate((o) => (o.d.seg = { a: 'AA==' }))],
    ['a header with an object value', mutate((o) => (o.d.headers = { a: { b: 1 } }))],
    ['a string status', mutate((o) => (o.d.status = '200'))],
    ['a bad cache control', mutate((o) => (o.c = { r: 'soon' }))],
  ])('decodes %s as a miss', (_name, raw) => {
    expect(decodeEntry(raw as string | null)).toBeNull();
  });

  it('never lets a stored "__proto__" header change an object prototype', () => {
    const raw = mutate((o) => (o.d.headers = JSON.parse('{"__proto__":"x","a":"b"}')));
    const decoded = decodeEntry(raw);
    const headers = decoded?.value.kind === 'APP_PAGE' ? decoded.value.headers : undefined;
    expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).a).toBeUndefined();
    expect(headers?.a).toBe('b');
  });
});
