// core-bounds.test.ts: adversarial boundary tests for the SDK core (#12/#18). Each case pins a
// fail-closed answer for an input that used to slip through: dot, blank or padded path segments,
// non-finite query numbers, blank or padded replay selectors, a NaN price change in the local
// filter, and hex or negative numbers in venue decimal fields. Zero network: injected fetch.
import { describe, expect, it } from '@jest/globals';
import {
  NetworkError,
  Predictefy,
  ValidationError,
  filterMarkets,
  type MarketFilterCriteria,
} from '../src/index.js';
import { HttpClient } from '../src/http.js';
import { decimalField, stringField } from '../src/account/normalize-shared.js';
import { parseIntentDecimal } from '../src/venue-accounts/lossless-decimal.js';
import { finiteNumber } from '../src/venue-accounts/shared.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: 'pk_test_bounds', baseUrl: READS, execBaseUrl: EXEC, fetch: fn });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err,
  );
}

describe('request path segments', () => {
  it.each([
    ['a dot-dot id', '..'],
    ['a dot id', '.'],
    ['an empty id', ''],
    ['a blank id', '   '],
    ['a padded id', ' cl_1'],
    ['a tab-padded id', 'cl_1\t'],
  ])('rejects %s before any request leaves', async (_label, id) => {
    const { fn, calls } = fakeFetch(ok({}));
    const err = await rejection(client(fn).fetchCluster(id));
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('INVALID_PATH_SEGMENT');
    expect(calls).toHaveLength(0);
  });

  it('refuses a dot-dot execution id that would climb to a sibling exec route', async () => {
    const { fn, calls } = fakeFetch(ok({}));
    const err = await rejection(
      client(fn).exec.buildCancel({ venue: 'polymarket', executionId: '..', idempotencyKey: 'k1' }),
    );
    expect((err as ValidationError).code).toBe('INVALID_PATH_SEGMENT');
    expect(calls).toHaveLength(0);
  });

  it('refuses an empty exchange name and a blank webhook id', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok({}));
    const c = client(fn);
    await expect(c.exchange('' as 'polymarket').fetchMarkets()).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(c.webhooks.delete(' ')).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  it('still sends ids that only look unusual once encoded', async () => {
    const { fn, calls } = fakeFetch(ok({}), ok({}), ok({}));
    const c = client(fn);
    await c.fetchCluster('a b');
    await c.fetchCluster('a/b');
    // An encoded `%2e%2e` reaches the wire as %252e%252e, which no URL parser reads as a dot.
    await c.fetchCluster('%2e%2e');
    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/v1/clusters/a%20b',
      '/v1/clusters/a%2Fb',
      '/v1/clusters/%252e%252e',
    ]);
  });

  it('guards raw HttpClient paths, including percent-encoded dot segments', async () => {
    const { fn, calls } = fakeFetch(ok({}));
    const http = new HttpClient({ baseUrl: READS, fetchFn: fn });
    for (const path of ['/v1/a/%2e%2E/b', '/v1//b', '/v1/a/', 'v1/a', '/v1/%20']) {
      const err = await rejection(http.request('GET', path));
      expect((err as ValidationError).code).toBe('INVALID_PATH_SEGMENT');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('query values', () => {
  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['an invalid Date', new Date('not a date')],
  ])('rejects %s before any request leaves', async (_label, value) => {
    const { fn, calls } = fakeFetch(ok([]));
    const http = new HttpClient({ baseUrl: READS, fetchFn: fn });
    const err = await rejection(http.request('GET', '/v1/x', { query: { limit: value } }));
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('INVALID_QUERY_PARAM');
    expect((err as ValidationError).message).toContain('limit');
    expect(calls).toHaveLength(0);
  });

  it('keeps finite numbers, zero, negatives and valid Dates verbatim', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    const http = new HttpClient({ baseUrl: READS, fetchFn: fn });
    await http.request('GET', '/v1/x', {
      query: { a: 0, b: -1.5, c: new Date(0), d: undefined, e: null },
    });
    expect(parseUrl(calls[0]!.url).params.toString()).toBe(
      'a=0&b=-1.5&c=1970-01-01T00%3A00%3A00.000Z',
    );
  });
});

describe('history replay selectors', () => {
  const base = {
    venue: 'polymarket',
    outcomeId: 'out_1',
    kind: 'trades' as const,
    since: '2026-01-01T00:00:00.000Z',
    until: '2026-01-02T00:00:00.000Z',
  };

  it.each([
    ['a blank venue', { venue: ' ' }],
    ['a padded venue', { venue: 'polymarket ' }],
    ['an empty outcomeId', { outcomeId: '' }],
    ['a padded outcomeId', { outcomeId: ' out_1' }],
    ['a blank marketId', { marketId: '  ' }],
    ['an empty cursor', { cursor: '' }],
    ['a NaN since', { since: Number.NaN }],
    ['an Infinity until', { until: Number.POSITIVE_INFINITY }],
    ['a fractional epoch', { since: 1.5 }],
    ['an invalid Date', { until: new Date('nope') }],
    ['a blank since string', { since: ' ' }],
  ])('rejects %s before any request leaves', async (_label, patch) => {
    const { fn, calls } = fakeFetch();
    const err = await rejection(client(fn).historyReplay({ ...base, ...patch }));
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('INVALID_REPLAY_PARAM');
    expect(calls).toHaveLength(0);
  });

  it('treats a blank next cursor from the server as a broken page, not more data', async () => {
    const body = `${JSON.stringify({ k: 'cursor', next: '  ', rows: 0 })}\n`;
    const { fn } = fakeFetch(new Response(body, { status: 200 }));
    const err = await rejection(client(fn).historyReplay(base));
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as NetworkError).code).toBe('INVALID_RESPONSE');
  });
});

describe('filterMarkets price-change bounds', () => {
  const criteria: MarketFilterCriteria = {
    priceChange24h: { outcome: 'yes', min: -0.1, max: 0.1 },
  };
  const lowOnly: MarketFilterCriteria = { priceChange24h: { outcome: 'yes', min: 0 } };

  it.each([
    ['NaN', Number.NaN, criteria],
    ['Infinity', Number.POSITIVE_INFINITY, lowOnly],
    ['-Infinity', Number.NEGATIVE_INFINITY, { priceChange24h: { outcome: 'yes', max: 0 } }],
  ])('never matches a %s price change', (_label, change, c) => {
    const market = { title: 'm', yes: { price: 0.5, priceChange24h: change } };
    expect(filterMarkets([market], c as MarketFilterCriteria)).toEqual([]);
  });

  it('still matches a finite in-range change and skips sparse or bad rows', () => {
    const good = { title: 'm', yes: { price: 0.5, priceChange24h: 0.05 } };
    const items = [null, 7, 'x', [], { yes: null }, { yes: { priceChange24h: '0.05' } }, good];
    expect(filterMarkets(items, criteria)).toEqual([good]);
  });
});

describe('venue decimal and id fields', () => {
  it.each(['0x10', '0X1f', '0b101', '0o17', 'Infinity', '-Infinity', 'NaN', '1_000', ''])(
    'decimalField and finiteNumber refuse %p',
    (raw) => {
      expect(decimalField({ v: raw }, 'v')).toBeNull();
      expect(finiteNumber(raw)).toBeNull();
    },
  );

  it.each([
    ['0.56', 0.56],
    ['-1.25', -1.25],
    ['+3', 3],
    ['.5', 0.5],
    ['5.', 5],
    ['1e-4', 0.0001],
    ['2E3', 2000],
    [' 12 ', 12],
  ])('decimalField and finiteNumber keep the decimal %p', (raw, value) => {
    expect(decimalField({ v: raw }, 'v')).toBe(value);
    expect(finiteNumber(raw)).toBe(value);
  });

  it('keeps the existing number and bad-type behavior', () => {
    expect(decimalField({ v: 1.5 }, 'v')).toBe(1.5);
    expect(decimalField({ v: Number.NaN }, 'v')).toBeNull();
    expect(decimalField({ v: null }, 'v')).toBeNull();
    expect(decimalField({ v: true }, 'v')).toBeNull();
    expect(finiteNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(finiteNumber({})).toBeNull();
  });

  it('stringField treats a whitespace-only id as absent but keeps real values verbatim', () => {
    expect(stringField({ id: '   ' }, 'id')).toBeNull();
    expect(stringField({ id: '\t\n' }, 'id')).toBeNull();
    expect(stringField({ id: '' }, 'id')).toBeNull();
    expect(stringField({ id: 42 }, 'id')).toBeNull();
    expect(stringField({ id: 'ord_1' }, 'id')).toBe('ord_1');
  });

  it('parseIntentDecimal refuses a negative number as it already refuses a negative string', () => {
    expect(parseIntentDecimal('-0.5')).toBeNull();
    expect(parseIntentDecimal(-0.5)).toBeNull();
    expect(parseIntentDecimal(-1)).toBeNull();
    expect(parseIntentDecimal(Number.NaN)).toBeNull();
    expect(parseIntentDecimal(0)).toEqual({ text: '0', units: 0n, numericValue: 0 });
    expect(parseIntentDecimal('0.5')?.units).toBe(500_000_000_000_000_000n);
  });
});
