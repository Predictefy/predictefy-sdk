// cross-toolkit-parity.test.ts: pins client-side parity between the TypeScript SDK and the
// Python SDK (sdks/python/tests/test_cross_toolkit_parity.py) across all customer-facing
// read, history, and execution methods: query serialization, defaults, pagination cursors,
// response unwrapping, input bounds, and error/retry mapping. Uses synthetic venue slugs only.
import { describe, expect, it } from '@jest/globals';
import {
  NetworkError,
  NotSupportedError,
  Predictefy,
  PredictefyError,
  RateLimitedError,
  ValidationError,
  type ExchangeName,
  type FetchEventsParams,
} from '../src/index.js';
import { apiError, fakeFetch, jsonResponse, ok, parseUrl } from './helpers.js';

const READS_URL = 'https://reads.parity.test';
const EXEC_URL = 'https://exec.parity.test';
const KEY = 'pk_parity_test_key';

function makeSdk(
  fn: typeof fetch,
  extra: Partial<ConstructorParameters<typeof Predictefy>[0]> = {},
): Predictefy {
  return new Predictefy({
    apiKey: KEY,
    baseUrl: READS_URL,
    execBaseUrl: EXEC_URL,
    fetch: fn,
    sleep: async () => {},
    ...extra,
  });
}

const profileMeta = {
  aggregateScope: 'eligible-members-v1',
  aggregatePolicy: 'all-known-compatible-units-v1',
  representativePolicy: 'full-group-price-volume-liquidity-v1',
  sort: 'volume',
  sortDir: 'desc',
  undated: 'include',
  pagination: 'mutable-offset',
};
const keywordMeta = {
  ...profileMeta,
  searchProfile: 'event-keyword-full-v1',
  searchCorpus: 'member-question-title-v1',
  searchMode: 'lexical',
  searchMatch: 'word',
  query: 'rate cut',
  searchSynonymsRevision: 'search-synonyms-v1',
};

describe('cross-toolkit parity: query parameter serialization and defaults', () => {
  it('fetchMarkets serializes CSV arrays, empty lists, booleans, and omits unasked defaults', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]), ok([]));
    const sdk = makeSdk(fn);

    await sdk.router.fetchMarkets();
    await sdk.router.fetchMarkets({
      venues: ['venue-a', 'venue-b'],
      categories: ['politics', 'crypto'],
      excludeCategories: ['mentions', 'other'],
      tags: ['nfl', 'nba'],
      excludeTags: ['alpha', 'beta'],
      ids: ['venue-a:m1', 'venue-b:m2'],
      incentives: ['liquidity', 'volume'],
      rewardsOnly: true,
      limit: 25,
      offset: 5,
    });
    await sdk.router.fetchMarkets({ venues: [] });

    expect(parseUrl(calls[0]!.url).params.toString()).toBe('');

    const q = parseUrl(calls[1]!.url).params;
    expect(q.getAll('venues')).toEqual(['venue-a,venue-b']);
    expect(q.getAll('categories')).toEqual(['politics,crypto']);
    expect(q.getAll('excludeCategories')).toEqual(['mentions,other']);
    expect(q.getAll('tags')).toEqual(['nfl,nba']);
    expect(q.getAll('excludeTags')).toEqual(['alpha,beta']);
    expect(q.getAll('ids')).toEqual(['venue-a:m1,venue-b:m2']);
    expect(q.getAll('incentives')).toEqual(['liquidity,volume']);
    expect(q.get('rewardsOnly')).toBe('true');
    expect(q.get('limit')).toBe('25');
    expect(q.get('offset')).toBe('5');

    // Empty array stays explicit (?venues=) so the server can reject empty venue lists with 400.
    const empty = parseUrl(calls[2]!.url).params;
    expect(empty.has('venues')).toBe(true);
    expect(empty.get('venues')).toBe('');
  });

  it('fetchEvents serializes CSV arrays, empty lists, and profile undated default', async () => {
    const { fn, calls } = fakeFetch(
      ok([]),
      ok([]),
      ok([], { meta: keywordMeta, page: { nextCursor: null } }),
    );
    const sdk = makeSdk(fn);

    await sdk.router.fetchEvents({
      venues: ['venue-a', 'venue-b'],
      categories: ['sports', 'culture'],
      excludeCategories: ['other'],
      tags: ['nba', 'nfl'],
      excludeTags: ['ai', 'memes'],
      eventAggregates: false,
    });
    await sdk.router.fetchEvents({ venues: [] });
    await sdk.router.fetchEvents({
      searchProfile: 'event-keyword-full-v1',
      query: '  RATE   cut ',
    });

    const q = parseUrl(calls[0]!.url).params;
    expect(q.getAll('venues')).toEqual(['venue-a,venue-b']);
    expect(q.getAll('categories')).toEqual(['sports,culture']);
    expect(q.getAll('excludeCategories')).toEqual(['other']);
    expect(q.getAll('tags')).toEqual(['nba,nfl']);
    expect(q.getAll('excludeTags')).toEqual(['ai,memes']);
    expect(q.get('eventAggregates')).toBe('false');

    expect(parseUrl(calls[1]!.url).params.get('venues')).toBe('');
    expect(parseUrl(calls[2]!.url).params.get('undated')).toBe('include');
  });

  it('fetchMatchedMarketClusters serializes CSV list filters, booleans, and ISO timestamps', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const sdk = makeSdk(fn);

    await sdk.router.fetchMatchedMarketClusters({
      venues: ['venue-a', 'venue-b'],
      excludeVenues: ['venue-c'],
      relations: ['identity', 'subset'],
      hasDiscrepancy: true,
      includeRawMatches: false,
      updatedSince: new Date('2026-07-01T00:00:00.000Z'),
      limit: 10,
    });
    await sdk.router.fetchMatchedMarketClusters({ venues: [] });

    const q = parseUrl(calls[0]!.url).params;
    expect(q.getAll('venues')).toEqual(['venue-a,venue-b']);
    expect(q.getAll('excludeVenues')).toEqual(['venue-c']);
    expect(q.getAll('relations')).toEqual(['identity,subset']);
    expect(q.get('hasDiscrepancy')).toBe('true');
    expect(q.get('includeRawMatches')).toBe('false');
    expect(q.get('updatedSince')).toBe('2026-07-01T00:00:00.000Z');
    expect(q.get('limit')).toBe('10');

    expect(parseUrl(calls[1]!.url).params.get('venues')).toBe('');
  });

  it('fetchArbitrage serializes booleans, two-decimal stake, and rejects bad stake bounds', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    const sdk = makeSdk(fn);

    await sdk.router.fetchArbitrage({
      contracts: 50,
      stake: 100,
      executableOnly: true,
      venue: 'venue-a',
      limit: 50,
    });

    const q = parseUrl(calls[0]!.url).params;
    expect(Object.fromEntries(q)).toEqual({
      contracts: '50',
      stake: '100.00',
      executableOnly: 'true',
      venue: 'venue-a',
      limit: '50',
    });

    for (const badStake of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 1.005, 1_000_000.01]) {
      await expect(sdk.router.fetchArbitrage({ stake: badStake })).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    await expect(sdk.router.fetchArbitrage({ stake: 50, limit: 101 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(calls).toHaveLength(1);
  });

  it('fetchOHLCV, fetchOrderBook, fetchOrderBooks, and fetchSparklines match wire shapes', async () => {
    const { fn, calls } = fakeFetch(
      ok([{ timestamp: 1700000000000, open: 0.4, high: 0.6, low: 0.35, close: 0.55 }], {
        meta: { provenance: 'predictefy-store' },
      }),
      ok({ bids: [{ price: 0.49, size: 10 }], asks: [{ price: 0.51, size: 12 }] }),
      ok({ 'o-1': { bids: [], asks: [] } }),
      ok([], { meta: { provenance: 'predictefy-store', resolution: '1h', points: 0 } }),
    );
    const sdk = makeSdk(fn);
    const ex = sdk.exchange('venue-a' as ExchangeName);

    const candles = await ex.fetchOHLCV({
      outcomeId: 'o-1',
      resolution: '1h',
      start: 1700000000000,
      end: new Date('2026-01-01T00:00:00.000Z'),
      limit: 24,
    });
    const book = await ex.fetchOrderBook({ outcomeId: 'o-1', limit: 5 });
    const books = await ex.fetchOrderBooks(['o-1', 'o-2']);
    const sparks = await ex.fetchSparklines(['o-1'], { hours: 24, resolution: '1h' });

    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
      outcomeId: 'o-1',
      resolution: '1h',
      start: '1700000000000',
      end: '2026-01-01T00:00:00.000Z',
      limit: '24',
    });
    expect(candles).toHaveLength(1);
    expect(candles.meta).toEqual({ provenance: 'predictefy-store' });

    expect(Object.fromEntries(parseUrl(calls[1]!.url).params)).toEqual({
      outcomeId: 'o-1',
      limit: '5',
    });
    expect(book.bids[0]).toEqual({ price: 0.49, size: 10 });

    expect(calls[2]!.method).toBe('POST');
    expect(JSON.parse(calls[2]!.body!)).toEqual({ args: [['o-1', 'o-2']] });
    expect(books['o-1']).toEqual({ bids: [], asks: [] });

    expect(calls[3]!.method).toBe('POST');
    expect(JSON.parse(calls[3]!.body!)).toEqual({
      args: [['o-1'], { hours: 24, resolution: '1h' }],
    });
    expect(sparks.meta?.resolution).toBe('1h');
  });
});

describe('cross-toolkit parity: event profiles', () => {
  const searchProfile = 'event-keyword-full-v1';
  const topicParams = { topicProfile: 'event-native-topic-v1', topic: 'iran' } as const;
  const summary = { scope: 'eligible-members-v1', membershipComplete: true };
  const event = {
    markets: [{ marketId: 'm-1' }],
    catalogSummary: { ...summary, representativeMarketId: 'm-1' },
  };

  describe.each([
    {
      params: { searchProfile, query: 'rate cut' } as const,
      meta: keywordMeta,
      code: 'EVENT_SEARCH_PROFILE_IGNORED',
    },
    {
      params: topicParams,
      meta: {
        ...profileMeta,
        ...topicParams,
        topicCorpus: 'member-native-category-tags-v1',
        topicMatch: 'ascii-case-whitespace-whole-field-v1',
      },
      code: 'EVENT_TOPIC_PROFILE_IGNORED',
    },
  ])('$code', ({ params, meta, code }) => {
    it.each([
      { markets: [], representativeMarketId: undefined },
      { markets: [{}], representativeMarketId: undefined },
      { markets: null, representativeMarketId: undefined },
      { markets: { 0: { marketId: 'm-1' } }, representativeMarketId: 'm-1' },
      { markets: [{ marketId: null }], representativeMarketId: null },
      { markets: [{ marketId: '' }], representativeMarketId: '' },
      { markets: [{ marketId: ' \t ' }], representativeMarketId: ' \t ' },
      { markets: [{ marketId: '\u0085' }], representativeMarketId: '\u0085' },
      { markets: [{ marketId: 123 }], representativeMarketId: 123 },
      { markets: [{ marketId: 'm-1' }], representativeMarketId: 'm-1 ' },
    ])('rejects invalid representative IDs for %j', async ({ markets, representativeMarketId }) => {
      const badEvent = { markets, catalogSummary: { ...summary, representativeMarketId } };
      const { fn } = fakeFetch(
        ok([event, badEvent], { meta, nextCursor: null, page: { nextCursor: null, total: 2 } }),
      );
      await expect(makeSdk(fn).router.fetchEvents(params)).rejects.toMatchObject({
        constructor: PredictefyError,
        code,
        status: 0,
        retryable: false,
      });
    });
  });

  it.each([
    { q: '  RATE   cut ' },
    { query: ' RATE  cut ', q: 'rate\tcut' },
    { query: null, q: 'RATE\u0085cut' },
  ])('validates normalized aliases and preserves the wire values for %j', async (params) => {
    const { fn, calls } = fakeFetch(ok([event], { meta: keywordMeta }));
    const page = await makeSdk(fn).router.fetchEventsPaginated({
      searchProfile,
      ...params,
    } as FetchEventsParams);
    expect([...page]).toEqual([event]);
    const sent = parseUrl(calls[0]!.url).params;
    expect(sent.get('q')).toBe(params.q);
    expect(sent.get('query')).toBe(params.query ?? null);
  });

  it.each([
    { params: { query: 'rate cut', q: 'bitcoin' }, echo: 'rate cut' },
    { params: { query: 'rate cut', q: ' ' }, echo: 'rate cut' },
    { params: { query: '', q: 'rate cut' }, echo: 'rate cut' },
    { params: { q: '   ' }, echo: '' },
    { params: { query: '   ' }, echo: '' },
    { params: { query: 123 }, echo: '123' },
    { params: { query: 'rate cut', q: 123 }, echo: 'rate cut' },
    { params: { q: 'rate cut' }, echo: 'bitcoin' },
    { params: {}, echo: undefined },
  ])('refuses invalid keyword acknowledgement for %j', async ({ params, echo }) => {
    const { fn } = fakeFetch(ok([], { meta: { ...keywordMeta, query: echo } }));
    await expect(
      makeSdk(fn).router.fetchEvents({ searchProfile, ...params } as FetchEventsParams),
    ).rejects.toMatchObject({
      constructor: PredictefyError,
      code: 'EVENT_SEARCH_PROFILE_IGNORED',
      status: 0,
      retryable: false,
    });
  });
});

describe('cross-toolkit parity: fetchTrades archive pagination cursor', () => {
  it('lifts meta.nextCursor onto page.nextCursor and forwards cursor/marketId on follow-up', async () => {
    const trade = { id: 't-1', timestamp: 1700000000000, price: 0.52, amount: 10, side: 'buy' };
    const { fn, calls } = fakeFetch(
      ok([trade], {
        meta: {
          asOf: '2026-01-01T00:00:00.000Z',
          provenance: { source: 'archive' },
          coverage: { from: '2025-12-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z' },
          coverageStatus: 'complete',
          nextCursor: 'trades-cursor-2',
        },
      }),
      ok([], {
        meta: {
          asOf: null,
          provenance: { source: 'archive' },
          coverage: null,
          coverageStatus: 'none',
        },
      }),
    );
    const ex = makeSdk(fn).exchange('venue-a' as ExchangeName);

    const first = await ex.fetchTrades({
      outcomeId: 'o-1',
      marketId: 'm-1',
      start: 1700000000000,
      end: 1700003600000,
      limit: 50,
    });
    expect([...first]).toEqual([trade]);
    expect(first.nextCursor).toBe('trades-cursor-2');
    expect(first.meta?.nextCursor).toBe('trades-cursor-2');

    const second = await ex.fetchTrades({
      outcomeId: 'o-1',
      marketId: 'm-1',
      cursor: first.nextCursor,
    });
    expect([...second]).toEqual([]);
    expect(second.nextCursor).toBeUndefined();
    expect(Object.fromEntries(parseUrl(calls[1]!.url).params)).toEqual({
      outcomeId: 'o-1',
      marketId: 'm-1',
      cursor: 'trades-cursor-2',
    });
  });

  it('rejects a non-string meta.nextCursor as INVALID_RESPONSE', async () => {
    const { fn } = fakeFetch(ok([], { meta: { nextCursor: 12345 } }));
    const ex = makeSdk(fn).exchange('venue-a' as ExchangeName);

    await expect(ex.fetchTrades('o-1')).rejects.toMatchObject({
      constructor: NetworkError,
      code: 'INVALID_RESPONSE',
      retryable: false,
    });
  });
});

describe('cross-toolkit parity: execution reads, idempotency, bodies, and error mapping', () => {
  it('fetchOpenOrders forwards status=open, cursor, limit, endUserRef and fetchBalance reads GET', async () => {
    const { fn, calls } = fakeFetch(
      ok([{ executionId: 'e-1', status: 'acked' }], { nextCursor: 'ord-2' }),
      ok({ available: '100.00' }),
    );
    const sdk = makeSdk(fn);

    const orders = await sdk.exec.fetchOpenOrders({
      venue: 'venue-a',
      cursor: 'ord-1',
      limit: 20,
      endUserRef: 'user-42',
    });
    const balance = await sdk.exec.fetchBalance({ venue: 'venue-a' });

    expect(parseUrl(calls[0]!.url).path).toBe('/v1/exec/venue-a/orders');
    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
      status: 'open',
      cursor: 'ord-1',
      limit: '20',
      endUserRef: 'user-42',
    });
    expect(orders.nextCursor).toBe('ord-2');

    expect(calls[1]!.method).toBe('GET');
    expect(parseUrl(calls[1]!.url).path).toBe('/v1/exec/venue-a/balance');
    expect(balance).toEqual({ available: '100.00' });
  });

  it('buildOrder uses clientOrderId fallback and rejects blank/sentinel idempotency keys', async () => {
    const { fn, calls } = fakeFetch(ok({ executionId: 'e-1', venue: 'venue-a', status: 'built' }));
    const sdk = makeSdk(fn);

    await sdk.exec.buildOrder({
      venue: 'venue-a',
      clientOrderId: 'cid-99',
      price: 0.5,
      size: 10,
    });
    expect(calls[0]!.headers['idempotency-key']).toBe('cid-99');

    for (const badKey of ['', '   ', 'undefined', 'null']) {
      await expect(
        sdk.exec.buildOrder({ venue: 'venue-a', idempotencyKey: badKey }),
      ).rejects.toMatchObject({
        constructor: ValidationError,
        code: 'INVALID_IDEMPOTENCY_KEY',
        retryable: false,
      });
    }
    expect(calls).toHaveLength(1);
  });

  it('refuses non-finite numbers in POST JSON bodies before any network call', async () => {
    const { fn, calls } = fakeFetch(ok({}));
    const sdk = makeSdk(fn);

    await expect(
      sdk.exec.buildOrder({ venue: 'venue-a', price: Number.NaN }),
    ).rejects.toMatchObject({
      constructor: ValidationError,
      code: 'INVALID_BODY_PARAM',
      retryable: false,
    });
    expect(calls).toHaveLength(0);
  });

  it('maps 425 retryable, TRADING_HALTED string error, BRIDGE_UNSUPPORTED, and 429 retryable=false', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ success: false, error: { code: 'TOO_EARLY' } }, { status: 425 }),
      jsonResponse({ success: false, error: 'TRADING_HALTED' }, { status: 503 }),
      apiError(400, 'BRIDGE_UNSUPPORTED', 'bridge disabled'),
      apiError(429, 'RATE_LIMITED', 'quota exhausted', {
        retryable: false,
        headers: { 'retry-after': '5' },
      }),
    );
    const sdk = makeSdk(fn);
    const ex = sdk.exchange('venue-a' as ExchangeName);

    await expect(ex.fetchMarkets()).rejects.toMatchObject({
      constructor: PredictefyError,
      status: 425,
      retryable: true,
    });
    await expect(ex.fetchMarkets()).rejects.toMatchObject({
      status: 503,
      code: 'TRADING_HALTED',
      message: 'trading is halted',
      retryable: true,
    });
    await expect(ex.fetchMarkets()).rejects.toMatchObject({
      constructor: NotSupportedError,
      status: 400,
      code: 'BRIDGE_UNSUPPORTED',
    });
    await expect(ex.fetchMarkets()).rejects.toMatchObject({
      constructor: RateLimitedError,
      status: 429,
      retryable: false,
      retryAfterMs: 5000,
    });
    expect(calls).toHaveLength(4);
  });
});
