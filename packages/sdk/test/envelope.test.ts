// envelope.test.ts — {success, data, meta?, page?} unwrapping: methods return the
// data directly, with page/meta/nextCursor accessible on list results.
import { describe, it, expect } from '@jest/globals';
import { NetworkError, Predictefy } from '../src/index.js';
import type {
  DiscrepancyLegMarket,
  HistoryMeta,
  ResponseMeta,
  UnifiedMarket,
} from '../src/types.js';
import { fakeFetch, jsonResponse, ok } from './helpers.js';

function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: 'pk_test', fetch: fn });
}

const MARKET = {
  marketId: 'm1',
  title: 'Will it rain?',
  description: '',
  outcomes: [],
  volume24h: 10,
  liquidity: 5,
  url: 'https://x',
  asOf: '2026-07-01T00:00:00.000Z',
  provenance: { source: 'venue-rest' },
  capabilities: { read: true, trade: false, depth: false, history: true },
};

describe('envelope unwrapping', () => {
  it('list verbs return the data array with page/meta/nextCursor attached', async () => {
    const { fn } = fakeFetch(
      ok([MARKET], {
        meta: { asOf: '2026-07-01T00:00:00.000Z', provenance: { source: 'venue-rest' } },
        page: { limit: 1, offset: 0, total: 3, hasMore: true, nextCursor: 'c-next' },
        nextCursor: 'c-next',
      }),
    );
    const markets = await client(fn).polymarket.fetchMarkets({ limit: 1 });
    expect(markets).toHaveLength(1);
    expect(markets[0]!.title).toBe('Will it rain?');
    expect(markets.page).toEqual({
      limit: 1,
      offset: 0,
      total: 3,
      hasMore: true,
      nextCursor: 'c-next',
    });
    expect(markets.meta?.asOf).toBe('2026-07-01T00:00:00.000Z');
    expect(markets.nextCursor).toBe('c-next');
  });

  it('surfaces nextCursor from page.nextCursor when the top-level field is absent', async () => {
    const { fn } = fakeFetch(
      ok([], { page: { limit: 1, offset: 0, total: 2, hasMore: true, nextCursor: 'p-cur' } }),
    );
    const markets = await client(fn).polymarket.fetchMarkets();
    expect(markets.nextCursor).toBe('p-cur');
  });

  it('single-item verbs return the record itself', async () => {
    const { fn } = fakeFetch(ok(MARKET));
    const market = await client(fn).polymarket.fetchMarket('m1');
    expect(market.marketId).toBe('m1');
    expect(market.capabilities.read).toBe(true);
  });

  it('market records carry the parent event title and slug, null when none is stored', async () => {
    // Typed literals: both keys are required members of UnifiedMarket (`string | null`).
    const withoutEvent: UnifiedMarket = {
      // 2026-10-18: This fixture has no venue creation evidence.
      createdAt: null,
      ...MARKET,
      displayTitle: 'Will it rain?',
      provenance: { source: 'venue-rest' },
      eventTitle: null,
      eventSlug: null,
      imageResolved: null,
      imageSource: null,
      // 2026-11-08: required on UnifiedMarket; this fixture has no past close date.
      closeDatePassed: false,
      // 2026-11-07: required on UnifiedMarket; null when the venue states no expected instant.
      expectedResolutionDate: null,
    };
    const withEvent: UnifiedMarket = {
      ...withoutEvent,
      title: 'Presidential Election Winner 2028 - Tom Cotton',
      url: 'https://polymarket.com/event/presidential-election-winner-2028',
      // 2026-11-08: the title already names the event, so displayTitle equals title.
      displayTitle: 'Presidential Election Winner 2028 - Tom Cotton',
      eventTitle: 'Presidential Election Winner 2028',
      eventSlug: 'presidential-election-winner-2028',
    };
    const { fn } = fakeFetch(ok([withEvent, withoutEvent]));
    const [first, second] = await client(fn).polymarket.fetchMarkets();
    expect(first).toMatchObject({
      eventTitle: 'Presidential Election Winner 2028',
      eventSlug: 'presidential-election-winner-2028',
      displayTitle: 'Presidential Election Winner 2028 - Tom Cotton',
    });
    expect(second).toMatchObject({
      eventTitle: null,
      eventSlug: null,
      displayTitle: 'Will it rain?',
    });
  });

  it('market outcomes carry the derived display labels and keep label venue-native', async () => {
    // 2026-11-08 (display names path 6): current servers always send displayLabel; the compact
    // code appears only when a trusted team code exists. `label` stays the venue's own text.
    const withLabels = {
      ...MARKET,
      outcomes: [
        { outcomeId: 'yes', label: 'Yes', displayLabel: 'Yes', price: 0.6 },
        {
          outcomeId: 'home',
          label: 'Home team',
          displayLabel: 'Alpha Hawks',
          displayShortLabel: 'AHK',
          price: 0.4,
        },
      ],
    };
    const { fn } = fakeFetch(ok(withLabels));
    const market = await client(fn).polymarket.fetchMarket('m1');
    expect(market.outcomes.map((outcome) => outcome.label)).toEqual(['Yes', 'Home team']);
    expect(market.outcomes.map((outcome) => outcome.displayLabel)).toEqual(['Yes', 'Alpha Hawks']);
    expect(market.outcomes[1]!.displayShortLabel).toBe('AHK');
    expect(market.outcomes[0]!.displayShortLabel).toBeUndefined();
  });

  it('fetchOHLCV returns the candle array with its bare-string history meta attached', async () => {
    const candle = { timestamp: 1, open: 0.5, high: 0.6, low: 0.4, close: 0.55 };
    const { fn } = fakeFetch(ok([candle], { meta: { provenance: 'venue-native' } }));
    const candles = await client(fn).kalshi.fetchOHLCV({ outcomeId: 'o', resolution: '1d' });
    expect([...candles]).toEqual([candle]);
    expect(candles.meta).toEqual({ provenance: 'venue-native' });
  });

  // Card 2925: both fields are optional, and a failed source sends `complete` without a start.
  const incompleteMetas: HistoryMeta[] = [
    {
      provenance: 'predictefy-store',
      complete: false,
      coveredFrom: '2026-12-10T13:00:00.000Z',
    },
    { provenance: 'venue-native', complete: false },
  ];
  it.each(incompleteMetas)(
    'fetchOHLCV exposes the typed completeness fields of %j',
    async (meta) => {
      const { fn } = fakeFetch(ok([], { meta }));
      const candles = await client(fn).kalshi.fetchOHLCV({ outcomeId: 'o', resolution: '1h' });
      const complete: boolean | undefined = candles.meta?.complete;
      const coveredFrom: string | undefined = candles.meta?.coveredFrom;
      expect(complete).toBe(false);
      expect(coveredFrom).toBe(meta.coveredFrom);
    },
  );

  it('fetchTrades attaches meta (list without page)', async () => {
    const trade = { id: 't1', timestamp: 1, price: 0.5, amount: 2, side: 'buy' };
    const { fn } = fakeFetch(
      ok([trade], { meta: { asOf: null, provenance: { source: 'venue-rest' } } }),
    );
    const trades = await client(fn).polymarket.fetchTrades('o-1');
    expect(trades[0]!.id).toBe('t1');
    expect(trades.meta?.provenance?.source).toBe('venue-rest');
    expect(trades.page).toBeUndefined();
  });

  // 2026-10-29: unavailable pairs with a null coverage, and the
  // trade-page meta types both coverage shapes.
  it('fetchTrades keeps meta.coverageStatus for archive pages', async () => {
    const trade = { id: 't1', timestamp: 1, price: 0.5, amount: 2, side: 'buy' };
    const { fn } = fakeFetch(
      ok([trade], {
        meta: {
          asOf: null,
          provenance: { source: 'archive' },
          coverage: null,
          coverageStatus: 'unavailable',
        },
      }),
    );
    const trades = await client(fn).polymarket.fetchTrades('o-1');
    const status: 'complete' | 'none' | 'unavailable' | undefined = trades.meta?.coverageStatus;
    const coverage: { from: string; to: string } | null | undefined = trades.meta?.coverage;
    expect(status).toBe('unavailable');
    expect(coverage).toBeNull();
    if (trades.meta) {
      // Type-level: coverage accepts both documented shapes.
      trades.meta.coverage = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' };
      trades.meta.coverage = null;
    }
  });

  it('fetchOrderBooks returns the outcome-keyed record', async () => {
    const books = { 'o-1': { bids: [], asks: [] }, 'o-2': { bids: [], asks: [] } };
    const { fn } = fakeFetch(ok(books));
    const result = await client(fn).polymarket.fetchOrderBooks(['o-1', 'o-2']);
    expect(Object.keys(result)).toEqual(['o-1', 'o-2']);
  });

  it('fetchSparklines posts [items, options] and attaches the store-only meta', async () => {
    const series = [
      {
        id: 'o-1',
        marketId: null,
        status: 'ok',
        outcomeId: 'kalshi:m1:o-1',
        ambiguous: false,
        lane: 'stored',
        timestamps: [1, 2],
        closes: [0.4, 0.5],
        sourceTypes: ['true-candle'],
        quality: 'ok',
        isTrueCandle: true,
      },
    ];
    const meta = {
      provenance: 'predictefy-store',
      resolution: '1h',
      start: '2026-10-05T00:00:00.000Z',
      end: '2026-10-12T00:00:00.000Z',
      clampedToPlanWindow: false,
      points: 2,
    };
    const { fn, calls } = fakeFetch(ok(series, { meta }));
    const batch = await client(fn).kalshi.fetchSparklines(
      ['o-1', { outcomeId: 'o-2', marketId: 'm2' }],
      {
        hours: 168,
      },
    );
    expect(batch).toHaveLength(1);
    expect(batch[0]!.status).toBe('ok');
    expect(batch.meta).toEqual(meta);
    const call = calls[0]!;
    expect(call.url).toContain('/api/kalshi/fetchSparklines');
    expect(call.method).toBe('POST');
    expect(JSON.parse(String(call.body))).toEqual({
      args: [['o-1', { outcomeId: 'o-2', marketId: 'm2' }], { hours: 168 }],
    });
  });

  it('getExecutionPrice unwraps a falsy 0 (unfillable) correctly', async () => {
    const { fn } = fakeFetch(ok(0));
    const price = await client(fn).kalshi.getExecutionPrice({ bids: [], asks: [] }, 'buy', 1e9);
    expect(price).toBe(0);
  });

  it('fetchDiscrepancies surfaces the live-overlay meta honestly', async () => {
    const { fn } = fakeFetch(
      ok([], {
        meta: { live: true, provenance: { source: 'predictefy-live' } },
        page: { limit: 20, offset: 0, total: 0, hasMore: false },
      }),
    );
    const discrepancies = await client(fn).fetchDiscrepancies({ live: true });
    expect(discrepancies.meta?.live).toBe(true);
    expect(discrepancies.meta?.provenance?.source).toBe('predictefy-live');
  });

  it('fetchDiscrepancies surfaces live timings', async () => {
    const { fn } = fakeFetch(
      ok([], {
        meta: { timings: { booksMs: 12, recomputeMs: 4, totalMs: 16 } },
        page: { limit: 10, offset: 0, total: 0, hasMore: false },
      }),
    );
    const discrepancies = await client(fn).fetchDiscrepancies({ live: true });
    expect(discrepancies.meta?.timings?.booksMs).toBe(12);
    expect(discrepancies.meta?.timings?.recomputeMs).toBe(4);
    expect(discrepancies.meta?.timings?.totalMs).toBe(16);
  });

  it.each([{ matchQualityDegraded: true as const }, {}])(
    'fetchDiscrepancies surfaces matchQualityDegraded from meta %j',
    async (meta: Pick<ResponseMeta, 'matchQualityDegraded'>) => {
      const { fn } = fakeFetch(ok([], { meta }));
      const discrepancies = await client(fn).fetchDiscrepancies();
      const degraded: true | undefined = discrepancies.meta?.matchQualityDegraded;
      expect(degraded).toBe(meta.matchQualityDegraded);
      expect(discrepancies.meta).toEqual(meta);
    },
  );

  it('fetchDiscrepancies surfaces expanded leg markets', async () => {
    const lowMarket: DiscrepancyLegMarket = {
      title: 'Will it rain?',
      venue: 'polymarket',
      status: 'open',
      closeDate: null,
      image: null,
      imageResolved: null,
      imageSource: null,
      volume24h: 10,
      liquidity: 5,
    };
    const highMarket: DiscrepancyLegMarket = {
      title: 'Will it rain tomorrow?',
      venue: 'kalshi',
      status: 'open',
      closeDate: '2026-07-02T00:00:00.000Z',
      image: 'https://example.com/rain.png',
      imageResolved: 'https://example.com/rain.png',
      imageSource: 'venue',
      volume24h: 20,
      liquidity: 8,
    };
    const discrepancy = {
      clusterId: 'c1',
      question: 'Will it rain?',
      venues: ['polymarket', 'kalshi'],
      spread: 0.2,
      low: {
        venue: 'polymarket',
        canonicalMarketId: 'polymarket:m1',
        yesPrice: 0.4,
        market: lowMarket,
      },
      high: {
        venue: 'kalshi',
        canonicalMarketId: 'kalshi:m2',
        yesPrice: 0.6,
        market: highMarket,
      },
      similarity: 0.95,
      label: 'indicative price discrepancy',
      asOf: '2026-07-01T00:00:00.000Z',
    };
    const { fn } = fakeFetch(ok([discrepancy]));
    const discrepancies = await client(fn).fetchDiscrepancies({ expand: ['markets'] });
    expect(discrepancies[0]!.low.market).toEqual(lowMarket);
    expect(discrepancies[0]!.high.market).toEqual(highMarket);
  });

  it('fetchCluster returns the detail with members; billing.checkout returns the session', async () => {
    const detail = { clusterId: 'c1', members: [{ clusterId: 'c1', marketPk: 'polymarket:m1' }] };
    const { fn } = fakeFetch(ok(detail), ok({ url: 'https://checkout.stripe.com/s/2' }));
    const c = client(fn);
    const cluster = await c.fetchCluster('c1');
    expect(cluster.members).toHaveLength(1);
    const session = await c.billing.checkout({ packId: 'pro' });
    expect(session.url).toBe('https://checkout.stripe.com/s/2');
  });
});

describe('strict list envelope shape validation', () => {
  const INVALID_LIST_DATA_CASES: Array<[string, Record<string, unknown>]> = [
    ['null data', { success: true, data: null }],
    ['missing data', { success: true }],
    ['plain object data', { success: true, data: {} }],
    ['string data', { success: true, data: 'oops' }],
    ['number data', { success: true, data: 42 }],
    ['boolean data', { success: true, data: true }],
  ];

  const INVALID_OBJECT_FIELD_CASES: Array<[string, unknown]> = [
    ['null', null],
    ['array', []],
    ['string', 'bad'],
    ['number', 123],
    ['boolean', false],
  ];

  const expectedInvalidResponse = {
    status: 200,
    code: 'INVALID_RESPONSE',
    retryable: false,
  };

  it.each(INVALID_LIST_DATA_CASES)(
    'fetchMarkets rejects %s with typed NetworkError(INVALID_RESPONSE)',
    async (_label, body) => {
      const { fn } = fakeFetch(jsonResponse(body));
      const err = await client(fn)
        .polymarket.fetchMarkets()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it.each(INVALID_OBJECT_FIELD_CASES)(
    'fetchMarkets rejects malformed page (%s) with NetworkError(INVALID_RESPONSE)',
    async (_label, badPage) => {
      const { fn } = fakeFetch(jsonResponse({ success: true, data: [], page: badPage }));
      const err = await client(fn)
        .polymarket.fetchMarkets()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it.each(INVALID_OBJECT_FIELD_CASES)(
    'fetchMarkets rejects malformed meta (%s) with NetworkError(INVALID_RESPONSE)',
    async (_label, badMeta) => {
      const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta: badMeta }));
      const err = await client(fn)
        .polymarket.fetchMarkets()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it('fetchMarkets preserves legitimate empty arrays and null nextCursor', async () => {
    const { fn } = fakeFetch(
      jsonResponse({
        success: true,
        data: [],
        page: { limit: 10, offset: 0, total: 0, hasMore: false, nextCursor: null },
        nextCursor: null,
      }),
    );
    const markets = await client(fn).polymarket.fetchMarkets();
    expect(Array.isArray(markets)).toBe(true);
    expect(markets).toHaveLength(0);
    expect(markets.page?.total).toBe(0);
    expect(markets.nextCursor).toBeUndefined();
  });

  it.each(INVALID_LIST_DATA_CASES)(
    'fetchTrades rejects %s with typed NetworkError(INVALID_RESPONSE)',
    async (_label, body) => {
      const { fn } = fakeFetch(jsonResponse(body));
      const err = await client(fn)
        .polymarket.fetchTrades('o-1')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it.each(INVALID_LIST_DATA_CASES)(
    'fetchOHLCV rejects %s with typed NetworkError(INVALID_RESPONSE)',
    async (_label, body) => {
      const { fn } = fakeFetch(jsonResponse(body));
      const err = await client(fn)
        .kalshi.fetchOHLCV({ outcomeId: 'o-1', resolution: '1h' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it.each(INVALID_OBJECT_FIELD_CASES)(
    'fetchOHLCV rejects malformed meta (%s) with NetworkError(INVALID_RESPONSE)',
    async (_label, badMeta) => {
      const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta: badMeta }));
      const err = await client(fn)
        .kalshi.fetchOHLCV({ outcomeId: 'o-1', resolution: '1h' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it('fetchOHLCV accepts legitimate empty array', async () => {
    const { fn } = fakeFetch(ok([]));
    const candles = await client(fn).kalshi.fetchOHLCV({ outcomeId: 'o-1', resolution: '1h' });
    expect(Array.isArray(candles)).toBe(true);
    expect(candles).toHaveLength(0);
    expect(candles.meta).toBeUndefined();
  });

  it('feeds.fetchOHLCV rejects non-array data with NetworkError(INVALID_RESPONSE)', async () => {
    const { fn } = fakeFetch(jsonResponse({ success: true, data: {} }));
    const err = await client(fn)
      .feeds.fetchOHLCV({ feed: 'binance', symbol: 'BTC/USDT', timeframe: '1h' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject(expectedInvalidResponse);
  });

  it.each(INVALID_LIST_DATA_CASES)(
    'fetchOrderBook range mode (since+until) rejects %s with NetworkError(INVALID_RESPONSE)',
    async (_label, body) => {
      const { fn } = fakeFetch(jsonResponse(body));
      const err = await client(fn)
        .kalshi.fetchOrderBook({
          outcomeId: 'KX-YES',
          since: '2026-08-08T10:00:00.000Z',
          until: '2026-08-08T11:00:00.000Z',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it.each(INVALID_OBJECT_FIELD_CASES)(
    'fetchOrderBook range mode rejects malformed meta (%s) with NetworkError(INVALID_RESPONSE)',
    async (_label, badMeta) => {
      const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta: badMeta }));
      const err = await client(fn)
        .kalshi.fetchOrderBook({
          outcomeId: 'KX-YES',
          since: '2026-08-08T10:00:00.000Z',
          until: '2026-08-08T11:00:00.000Z',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it('fetchOrderBook range mode accepts legitimate empty array', async () => {
    const { fn } = fakeFetch(ok([]));
    const books = await client(fn).kalshi.fetchOrderBook({
      outcomeId: 'KX-YES',
      since: '2026-08-08T10:00:00.000Z',
      until: '2026-08-08T11:00:00.000Z',
    });
    expect(Array.isArray(books)).toBe(true);
    expect(books).toHaveLength(0);
  });

  it.each([
    ['null data', { success: true, data: null }],
    ['missing data', { success: true }],
    ['array data', { success: true, data: [] }],
    ['string data', { success: true, data: 'oops' }],
    ['number data', { success: true, data: 42 }],
  ] as Array<[string, Record<string, unknown>]>)(
    'fetchOrderBook single mode rejects %s with NetworkError(INVALID_RESPONSE)',
    async (_label, body) => {
      const { fn } = fakeFetch(jsonResponse(body));
      const err = await client(fn)
        .polymarket.fetchOrderBook('o-1')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    },
  );

  it('fetchOrderBook single mode keeps live books backward-compatible and attaches valid archive meta', async () => {
    const book = { bids: [{ price: 0.4, size: 10 }], asks: [{ price: 0.6, size: 5 }] };
    const archiveMeta = {
      snapshotTs: '2026-08-08T10:00:00.000Z',
      provenance: { source: 'archive' },
      gapsInWindow: 0,
    };
    const { fn } = fakeFetch(ok({ ...book }), ok({ ...book }, { meta: archiveMeta }));
    const c = client(fn).polymarket;

    const live = await c.fetchOrderBook('o-1');
    expect(live).toEqual(book);
    expect('meta' in live).toBe(false);

    const archived = await c.fetchOrderBook({
      outcomeId: 'o-1',
      at: '2026-08-08T10:00:00.000Z',
    });
    expect(archived.bids).toEqual(book.bids);
    expect((archived as unknown as { meta?: unknown }).meta).toEqual(archiveMeta);
  });

  it('fetchOrderBook single mode rejects malformed meta with NetworkError(INVALID_RESPONSE)', async () => {
    const { fn } = fakeFetch(
      jsonResponse({ success: true, data: { bids: [], asks: [] }, meta: 'bad' }),
    );
    const err = await client(fn)
      .polymarket.fetchOrderBook({ outcomeId: 'o-1', at: '2026-08-08T10:00:00.000Z' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NetworkError);
    expect(err).toMatchObject(expectedInvalidResponse);
  });

  it('sibling list helpers reject malformed envelopes with NetworkError(INVALID_RESPONSE)', async () => {
    const cases: Array<() => Promise<unknown>> = [
      () => {
        const { fn } = fakeFetch(jsonResponse({ success: true, data: null }));
        return client(fn).kalshi.fetchSparklines(['o-1']);
      },
      () => {
        const { fn } = fakeFetch(jsonResponse({ success: true, data: {} }));
        return client(fn).fetchBookEvents({
          venue: 'kalshi',
          outcomeId: 'KX-YES',
          since: '2026-08-08T10:00:00.000Z',
          until: '2026-08-08T11:00:00.000Z',
        });
      },
      () => {
        const { fn } = fakeFetch(jsonResponse({ success: true, data: 'oops' }));
        return client(fn).listPaperOrders();
      },
      () => {
        const { fn } = fakeFetch(jsonResponse({ success: true, data: null, meta: {} }));
        return client(fn).fetchSportsCompetitions();
      },
      () => {
        const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta: null, page: {} }));
        return client(fn).fetchSportsScreen();
      },
      () => {
        const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta: {}, page: null }));
        return client(fn).fetchSportsScreen();
      },
      () => {
        const { fn } = fakeFetch(jsonResponse({ success: true, data: {} }));
        return new Predictefy({
          apiKey: 'pk_test',
          execBaseUrl: 'https://exec.test',
          fetch: fn,
        }).exec.listConditionalOrders();
      },
    ];

    for (const run of cases) {
      const err = await run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject(expectedInvalidResponse);
    }
  });

  const INVALID_CURSOR_CASES: Array<[string, unknown]> = [
    ['number', 123],
    ['boolean', true],
    ['object', {}],
    ['array', []],
  ];

  it.each(INVALID_CURSOR_CASES)(
    'listPaperOrders rejects malformed meta.nextCursor (%s) with NetworkError(INVALID_RESPONSE)',
    async (_label, badCursor) => {
      const { fn } = fakeFetch(
        jsonResponse({ success: true, data: [], meta: { total: 1, nextCursor: badCursor } }),
      );
      const err = await client(fn)
        .listPaperOrders()
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject({
        ...expectedInvalidResponse,
        message: 'unexpected meta.nextCursor cursor in API response',
      });
    },
  );

  it.each([
    ['null', { total: 0, nextCursor: null }, undefined],
    ['omitted', { total: 0 }, undefined],
    ['string', { total: 2, nextCursor: 'cur-2' }, 'cur-2'],
  ] as Array<[string, Record<string, unknown>, string | undefined]>)(
    'listPaperOrders preserves legitimate %s meta.nextCursor',
    async (_label, meta, expectedCursor) => {
      const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta }));
      const page = await client(fn).listPaperOrders();
      expect(page.nextCursor).toBe(expectedCursor);
    },
  );

  it.each(INVALID_CURSOR_CASES)(
    'fetchBookEvents rejects malformed meta.cursor (%s) with NetworkError(INVALID_RESPONSE)',
    async (_label, badCursor) => {
      const { fn } = fakeFetch(
        jsonResponse({ success: true, data: [], meta: { truncated: true, cursor: badCursor } }),
      );
      const err = await client(fn)
        .fetchBookEvents({
          venue: 'kalshi',
          outcomeId: 'KX-YES',
          since: '2026-08-08T10:00:00.000Z',
          until: '2026-08-08T11:00:00.000Z',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).toMatchObject({
        ...expectedInvalidResponse,
        message: 'unexpected meta.cursor cursor in API response',
      });
    },
  );

  it.each([
    ['null', { truncated: false, cursor: null }, undefined],
    ['omitted', { truncated: false }, undefined],
    ['string', { truncated: true, cursor: 'events-2' }, 'events-2'],
  ] as Array<[string, Record<string, unknown>, string | undefined]>)(
    'fetchBookEvents preserves legitimate %s meta.cursor',
    async (_label, meta, expectedCursor) => {
      const { fn } = fakeFetch(jsonResponse({ success: true, data: [], meta }));
      const page = await client(fn).fetchBookEvents({
        venue: 'kalshi',
        outcomeId: 'KX-YES',
        since: '2026-08-08T10:00:00.000Z',
        until: '2026-08-08T11:00:00.000Z',
      });
      expect(page.nextCursor).toBe(expectedCursor);
    },
  );
});
