// sdk-client-hot-path-perf.test.ts: Golden parity digest, deterministic work-reduction proofs,
// and boundary/fail-closed tests for hot-path optimizations in packages/sdk/src/client.ts.
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { Predictefy, PredictefyError, ValidationError } from '../src/index.js';
import type {
  ArbitrageAssessment,
  ArbitrageUpdate,
  FeedTicker,
  OrderBook,
  OrderBookUpdate,
  PriceUpdate,
  SdkWebSocket,
  StreamArbitrageDeltaFrame,
  StreamArbitrageFrame,
  StreamArbitrageSnapshotFrame,
  StreamErrorFrame,
  StreamPriceFrame,
  StreamTrade,
  TradeUpdate,
} from '../src/types.js';
import { fakeFetch, ok } from './helpers.js';

type SocketEvent = { data?: unknown; code?: number; reason?: string; message?: unknown };
type SocketListener = (event?: SocketEvent) => void;

class FakeSocket implements SdkWebSocket {
  static last: FakeSocket | undefined;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private readonly messageListeners: SocketListener[] = [];
  private readonly closeListeners: SocketListener[] = [];
  private readonly errorListeners: SocketListener[] = [];

  constructor(readonly url: string) {
    FakeSocket.last = this;
  }

  addEventListener(type: string, listener: SocketListener): void {
    if (type === 'open') {
      this.readyState = 1;
      listener();
    } else if (type === 'message') {
      this.messageListeners.push(listener);
    } else if (type === 'close') {
      this.closeListeners.push(listener);
    } else if (type === 'error') {
      this.errorListeners.push(listener);
    }
  }

  removeEventListener(type: string, listener: (event?: { data?: unknown }) => void): void {
    if (type !== 'message') return;
    const idx = this.messageListeners.indexOf(listener);
    if (idx >= 0) this.messageListeners.splice(idx, 1);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  emitRaw(data: unknown): void {
    for (const listener of this.messageListeners) listener({ data });
  }

  emit(msg: unknown): void {
    this.emitRaw(JSON.stringify(msg));
  }
}

const READS = 'https://reads.example.test';
const EXEC = 'https://exec.example.test';
const STREAM = 'wss://stream.example.test/v1/stream';
const KEY = 'pk_test_hotpath';
const USER_AGENT = 'predictefy-sdk-test/1.0.0';

function makeClient(fetchFn?: typeof fetch, apiKey: string | undefined = KEY): Predictefy {
  return new Predictefy({
    apiKey,
    baseUrl: READS,
    execBaseUrl: EXEC,
    streamUrl: STREAM,
    userAgent: USER_AGENT,
    fetch: fetchFn,
    webSocket: FakeSocket,
  });
}

function makeBook(bid: number): OrderBook {
  return {
    bids: [{ price: bid, size: 50 }],
    asks: [{ price: Number((bid + 0.02).toFixed(4)), size: 40 }],
    timestamp: 1_780_000_000_000,
  };
}

function makeTrade(id: string, price: number): StreamTrade {
  return {
    id,
    time: '2026-10-06T00:00:00.000Z',
    timestamp: 1_791_244_800_000,
    type: 'Buy',
    usd: 25,
    outcome: 'Yes',
    shares: 50,
    price,
    maker: 'polymarket',
    transactionHash: '0xabc123',
  };
}

function makeAssessment(clusterId: string, netEdge: number): ArbitrageAssessment {
  const leg = (venue: string, side: 'yes' | 'no') => ({
    venue,
    canonicalMarketId: `${venue}:${clusterId}`,
    side,
    executable: true,
    reasons: [],
    vwap: 0.45,
    cost: 45,
    fee: 0,
    filled: 100,
    fullyFilled: true,
  });
  return {
    clusterId,
    question: `Question for ${clusterId}`,
    similarity: 0.96,
    contracts: 100,
    legs: { buyYes: leg('polymarket', 'yes'), buyNo: leg('kalshi', 'no') },
    resolution: { compatible: true, reason: '', auditReasons: [] },
    settlementFee: 0,
    totalCost: 90 - netEdge,
    payout: 100,
    netEdge,
    roi: netEdge / 100,
    resolutionEquivalence: 'verified',
    matchScore: 99,
    matchBand: 'verified',
    matchDifferences: [],
    executable: true,
    reasons: [],
    label: 'arbitrage',
    asOf: '2026-10-06T12:00:00.000Z',
  };
}

function makeSnapshotPart(
  seq: number,
  i: number,
  n: number,
  rows: ArbitrageAssessment[],
  limit: number,
): { type: 'arbitrage'; data: StreamArbitrageSnapshotFrame; ts: number } {
  return {
    type: 'arbitrage',
    data: {
      exchange: 'router',
      seq,
      kind: 'snapshot',
      computedAt: '2026-10-06T12:00:00.000Z',
      publishedAt: '2026-10-06T12:00:00.100Z',
      intervalMs: 3_000,
      heartbeatMs: 30_000,
      contracts: 100,
      limit,
      part: { i, n },
      rows,
    },
    ts: 1_791_288_000_100,
  };
}

function makeDeltaPart(
  seq: number,
  i: number,
  n: number,
  upserts: ArbitrageAssessment[],
  removes: string[],
  limit: number,
): { type: 'arbitrage'; data: StreamArbitrageDeltaFrame; ts: number } {
  return {
    type: 'arbitrage',
    data: {
      exchange: 'router',
      seq,
      kind: 'delta',
      computedAt: '2026-10-06T12:00:03.000Z',
      publishedAt: '2026-10-06T12:00:03.100Z',
      intervalMs: 3_000,
      heartbeatMs: 30_000,
      contracts: 100,
      limit,
      part: { i, n },
      upserts,
      removes,
    },
    ts: 1_791_288_003_100,
  };
}

function packList<T>(page: T[] & { meta?: unknown; page?: unknown; nextCursor?: string }) {
  return {
    items: [...page],
    meta: page.meta ?? null,
    page: page.page ?? null,
    nextCursor: page.nextCursor ?? null,
  };
}

const SPORTS_META = {
  asOf: '2026-10-06T12:00:00.000Z',
  degraded: false,
  degradedReason: null,
  engine: { heartbeatAt: '2026-10-06T12:00:00.000Z', lagMs: 0, fixtures: 1, blocks: 1 },
  index: { refreshedAt: '2026-10-06T12:00:00.000Z', fixtures: 1 },
};
const SPORTS_SCREEN_META = {
  ...SPORTS_META,
  freshness: { live: 30_000, day: 120_000, week: 1_200_000 },
  unplaced: {},
};
const SPORTS_FIXTURE_META = { ...SPORTS_SCREEN_META, rev: 4 };

const EXPECTED_GOLDEN_DIGEST = 'f3ac0861465c29bb487ed080a1500478b842ff32ca698d0f0ec416df0ba1aca2';

async function runGoldenCorpus(): Promise<{ digest: string; transcript: unknown }> {
  const afterIso = '2026-10-05T00:00:00.000Z';
  const beforeIso = '2026-10-07T00:00:00.000Z';
  const searchMeta = {
    searchProfile: 'event-keyword-full-v1',
    searchCorpus: 'member-question-title-v1',
    searchMode: 'lexical',
    searchMatch: 'word',
    query: 'bitcoin etf',
    searchSynonymsRevision: 'search-synonyms-v1',
    aggregateScope: 'eligible-members-v1',
    aggregatePolicy: 'all-known-compatible-units-v1',
    representativePolicy: 'full-group-price-volume-liquidity-v1',
    sort: 'volume',
    sortDir: 'desc',
    undated: 'include',
    pagination: 'mutable-offset',
    closeAfter: afterIso,
  };
  const topicMeta = {
    topicProfile: 'event-native-topic-v1',
    topic: 'iran',
    topicCorpus: 'member-native-category-tags-v1',
    topicMatch: 'ascii-case-whitespace-whole-field-v1',
    aggregateScope: 'eligible-members-v1',
    aggregatePolicy: 'all-known-compatible-units-v1',
    representativePolicy: 'full-group-price-volume-liquidity-v1',
    sort: 'volume',
    sortDir: 'desc',
    undated: 'include',
    pagination: 'mutable-offset',
    closeAfter: '2026-10-27T00:00:00.000Z',
  };
  const validEventSummary = {
    scope: 'eligible-members-v1',
    membershipComplete: true,
    representativeMarketId: 'm-rep-1',
  };

  const { fn, calls } = fakeFetch(
    // 1. fetchMarkets unbounded
    ok([{ marketId: 'm1', resolutionDate: '2026-10-06T00:00:00.000Z' }], { nextCursor: 'c-1' }),
    // 2. fetchMarkets bounded (various close instant formats)
    ok(
      [
        { marketId: 'm-iso', resolutionDate: '2026-10-06T01:02:03.456Z' },
        { marketId: 'm-sec', resolutionDate: '2026-10-06T01:02:03Z' },
        { marketId: 'm-date', resolutionDate: '2026-10-06' },
        { marketId: 'm-nano', resolutionDate: '2026-10-06T01:02:03.456789+02:00' },
        { marketId: 'm-epoch', resolutionDate: String(Date.parse('2026-10-06T10:00:00.000Z')) },
      ],
      { meta: { closeAfter: afterIso, closeBefore: beforeIso } },
    ),
    // 3. fetchMarkets bounded undated=include
    ok(
      [
        { marketId: 'm-dated', resolutionDate: '2026-10-06T00:00:00.000Z' },
        { marketId: 'm-undated', resolutionDate: null },
      ],
      { meta: { closeAfter: afterIso, closeBefore: beforeIso, undated: 'include' } },
    ),
    // 4. fetchEvents bounded
    ok(
      [
        {
          id: 'ev-1',
          markets: [
            { marketId: 'em-1', resolutionDate: '2026-10-06T00:00:00.000Z' },
            { marketId: 'em-2', resolutionDate: '2026-10-06T12:00:00.000Z' },
          ],
        },
        { id: 'ev-empty' },
      ],
      { meta: { closeAfter: afterIso, closeBefore: beforeIso } },
    ),
    // 5. fetchEvents searchProfile with Unicode + control whitespace
    ok(
      [
        {
          id: 'ev-search',
          markets: [{ marketId: 'm-rep-1', resolutionDate: null }],
          catalogSummary: validEventSummary,
        },
      ],
      { meta: searchMeta, page: { nextCursor: null } },
    ),
    // 6. fetchEvents topicProfile
    ok(
      [
        {
          id: 'ev-topic',
          markets: [{ marketId: 'm-rep-1', resolutionDate: null }],
          catalogSummary: validEventSummary,
        },
      ],
      { meta: topicMeta, page: { nextCursor: null, total: 1 }, nextCursor: null },
    ),
    // 7. fetchMarket string shorthand
    ok({ marketId: 'm-short', sourceExchange: 'polymarket' }),
    // 8. fetchMarket native lookup + detailProfile
    ok(
      { marketId: 'm-cond', sourceExchange: 'polymarket' },
      {
        meta: {
          detailProfile: 'polymarket-native-catalog-v1',
          nativeLookup: { kind: 'conditionId', value: '0xabcdef', marketId: 'm-cond' },
        },
      },
    ),
    // 9. fetchEvent string shorthand
    ok({ id: 'ev-short', markets: [] }),
    // 10. fetchEvent with detailProfile
    ok(
      { id: 'ev-detail', markets: [] },
      { meta: { detailProfile: 'polymarket-native-catalog-v1' } },
    ),
    // 11. fetchDiscrepancies without expand
    ok([{ clusterId: 'cl-1' }]),
    // 12. fetchDiscrepancies with expand
    ok([{ clusterId: 'cl-2' }]),
    // 13. fetchMatchedMarketClusters with filter object
    ok([{ clusterId: 'cl-m1' }]),
    // 14. fetchMatchedMarketClusters with market object
    ok([{ clusterId: 'cl-m2' }]),
    // 15. fetchMatchedEventClusters with filter object
    ok([{ clusterId: 'cl-e1' }]),
    // 16. fetchSportsFacets
    ok({ sports: [] }, { meta: SPORTS_META }),
    // 17. fetchSportsScreen with arrays and avgWeights
    ok([{ fixtureId: 'fx-1' }], {
      meta: SPORTS_SCREEN_META,
      page: { limit: 10, hasMore: false, nextCursor: null },
    }),
    // 18. fetchSportsFixtures without array/weight transforms
    ok([{ fixtureId: 'fx-2' }], {
      meta: SPORTS_SCREEN_META,
      page: { limit: 10, hasMore: true, nextCursor: 'fx-next' },
    }),
    // 19. compareFixturePrices
    ok([{ marketType: 'moneyline' }], { meta: SPORTS_FIXTURE_META }),
    // 20. fetchFixturePriceHistory (omitted degradedReason -> null)
    ok(
      { fixtureId: 'fx-1', series: [] },
      {
        meta: {
          asOf: '2026-10-06T12:00:00.000Z',
          from: '2026-10-06T10:00:00.000Z',
          to: '2026-10-06T12:00:00.000Z',
          interval: '5m',
          priceBasis: 'best_ask',
          retentionDays: 90,
          truncated: false,
          degraded: false,
        },
      },
    ),
    // 21. feeds.fetchTicker
    ok({ symbol: 'BTC/USDT', last: 65000 }),
    // 22. feeds.fetchTickers
    ok({ 'BTC/USDT': { symbol: 'BTC/USDT', last: 65000 } }),
    // 23. exec.callerAuthRequest (no query)
    ok({ method: 'POST', path: '/trade-api/v2/portfolio/orders' }),
    // 24. exec.callerAuthRequest (with purpose + subaccount)
    ok({ method: 'POST', path: '/trade-api/v2/portfolio/orders' }),
    // 25. exec.listConditionalOrders (array status + fireMode narrowing)
    ok(
      [
        { id: 'cond-1', fireMode: 'client' },
        { id: 'cond-2', fireMode: 'hosted' },
      ],
      { meta: { nextCursor: 'cond-next' } },
    ),
    // 26-29. exec.cancelAllOrders (page -> batch cancel wallet A -> submit A -> batch cancel wallet B (progressed))
    ok([
      {
        executionId: 'ex-1',
        intent: 'order',
        status: 'submitted',
        unsigned: { marketSlug: '  btc-100k ', owner: ' 0xAAA ' },
      },
      {
        executionId: 'ex-2',
        intent: 'order',
        status: 'partly_filled',
        unsigned: { marketSlug: 'btc-100k', owner: '0xaaa' },
      },
      {
        executionId: 'ex-3',
        intent: 'order',
        status: 'acked',
        unsigned: { marketSlug: 'btc-100k', owner: '0xBBB' },
      },
      {
        executionId: 'ex-skip',
        intent: 'order',
        status: 'filled',
        unsigned: { marketSlug: 'btc-100k', owner: '0xaaa' },
      },
    ]),
    ok({ executionId: 'bc-1', venue: 'limitless', intent: 'cancel', status: 'built' }),
    ok({ executionId: 'bc-1', venue: 'limitless', intent: 'cancel', status: 'submitted' }),
    ok({ executionId: 'bc-2', venue: 'limitless', intent: 'cancel', status: 'canceled' }),
    // 30-32. exec.cancelOpenOrders (page -> batch cancel -> submit)
    ok([
      { executionId: 'o-1', intent: 'order', marketId: 'mkt-1', venueRef: 'vr-1' },
      {
        executionId: 'o-direct',
        intent: 'order',
        marketId: 'mkt-1',
        venueRef: 'vr-2',
        submittedArtifact: { source: 'client-direct' },
      },
      { executionId: 'o-noref', intent: 'order', marketId: 'mkt-1', venueRef: null },
      { executionId: 'o-other', intent: 'order', marketId: 'mkt-2', venueRef: 'vr-3' },
    ]),
    ok({ executionId: 'bo-1', venue: 'polymarket', intent: 'cancel', status: 'built' }),
    ok({ executionId: 'bo-1', venue: 'polymarket', intent: 'cancel', status: 'submitted' }),
  );

  const sdk = makeClient(fn);
  const results: Record<string, unknown> = {};

  results.marketsUnbounded = packList(
    await sdk.router.fetchMarkets({ venues: ['kalshi', 'polymarket'], sort: 'volume', limit: 25 }),
  );
  results.marketsBounded = packList(
    await sdk.polymarket.fetchMarkets({
      closeAfter: '2026-10-05T02:00:00+02:00',
      closeBefore: new Date(beforeIso),
      undated: 'exclude',
    }),
  );
  results.marketsUndated = packList(
    await sdk.polymarket.fetchMarkets({
      closeAfter: afterIso,
      closeBefore: beforeIso,
      undated: 'include',
    }),
  );
  results.eventsBounded = packList(
    await sdk.router.fetchEvents({ closeAfter: afterIso, closeBefore: beforeIso }),
  );
  results.eventsSearch = packList(
    await sdk.router.fetchEvents({
      searchProfile: 'event-keyword-full-v1',
      query: '\u00a0  BITCOIN\u001f\tETF  \u3000',
      closeAfter: '2026-10-05',
    }),
  );
  results.eventsTopic = packList(
    await sdk.router.fetchEvents({
      topicProfile: 'event-native-topic-v1',
      topic: 'iran',
      closeAfter: '2026-10-27',
    }),
  );
  results.marketShort = await sdk.polymarket.fetchMarket('m-short');
  results.marketNative = await sdk.polymarket.fetchMarket({
    nativeLookupKind: 'conditionId',
    nativeLookupValue: '0xAbCdEf',
    detailProfile: 'polymarket-native-catalog-v1',
  });
  results.eventShort = await sdk.polymarket.fetchEvent('ev-short');
  results.eventDetail = await sdk.polymarket.fetchEvent({
    eventId: 'ev-detail',
    detailProfile: 'polymarket-native-catalog-v1',
  });
  results.discrepanciesPlain = packList(await sdk.fetchDiscrepancies({ live: true }));
  results.discrepanciesExpand = packList(await sdk.fetchDiscrepancies({ expand: ['markets'] }));
  results.matchedMarketsById = packList(
    await sdk.router.fetchMatchedMarketClusters({ marketId: 'polymarket:m1' }),
  );
  results.matchedMarketsByObj = packList(
    await sdk.router.fetchMatchedMarketClusters({
      market: {
        marketId: 'm2',
        sourceExchange: 'kalshi',
        slug: 's2',
        title: 't',
        displayTitle: 't',
        description: '',
        outcomes: [],
        volume24h: null,
        createdAt: null,
        liquidity: null,
        url: '',
        asOf: null,
        provenance: { source: 'venue-rest' },
        capabilities: { read: true, trade: false, depth: true, history: true },
        closeDatePassed: false,
        expectedResolutionDate: null,
        eventTitle: null,
        eventSlug: null,
        imageResolved: null,
        imageSource: null,
      },
    }),
  );
  results.matchedEventsById = packList(
    await sdk.router.fetchMatchedEventClusters({ eventId: 'kalshi:e1' }),
  );
  results.sportsFacets = await sdk.fetchSportsFacets({ sport: 'soccer', competition: 'epl' });
  results.sportsScreen = packList(
    await sdk.fetchSportsScreen({
      status: ['scheduled', 'live'],
      venues: ['kalshi', 'polymarket'],
      avgVenues: ['kalshi'],
      avgWeights: { kalshi: 0.6, polymarket: 0.4 },
      from: '2026-10-06T00:00:00Z',
    }),
  );
  results.sportsFixtures = packList(await sdk.fetchSportsFixtures({ sport: 'soccer', limit: 10 }));
  results.compareFixture = packList(
    await sdk.compareFixturePrices({
      fixtureId: 'soccer:epl:2026-10-06:ars-che',
      marketType: 'moneyline',
      venues: ['kalshi', 'polymarket'],
      avgVenues: ['kalshi'],
      avgWeights: { kalshi: 1, polymarket: 2 },
    }),
  );
  results.fixtureHistory = await sdk.fetchFixturePriceHistory({
    fixtureId: 'soccer:epl:2026-10-06:ars-che',
    marketType: 'moneyline',
    venues: ['kalshi', 'polymarket'],
    from: '2026-10-06T10:00:00Z',
    to: '2026-10-06T12:00:00Z',
    interval: '5m',
  });
  results.feedTicker = await sdk.feeds.fetchTicker({ feed: 'binance', symbol: 'BTC/USDT' });
  results.feedTickers = await sdk.feeds.fetchTickers({
    feed: 'binance',
    symbols: ['BTC/USDT', 'ETH/USDT'],
  });
  results.callerAuth1 = await sdk.exec.callerAuthRequest({ venue: 'kalshi', executionId: 'ex-1' });
  results.callerAuth2 = await sdk.exec.callerAuthRequest({
    venue: 'kalshi',
    executionId: 'ex-1',
    purpose: 'submit',
    subaccount: 2,
  });
  results.conditional = packList(
    await sdk.exec.listConditionalOrders({
      status: ['armed', 'triggered'],
      fireMode: 'client',
      limit: 20,
    }),
  );
  results.cancelAll = await sdk.exec.cancelAllOrders({
    venue: 'limitless',
    marketSlug: ' btc-100k ',
  });
  results.cancelOpen = await sdk.exec.cancelOpenOrders({
    venue: 'polymarket',
    marketId: 'mkt-1',
    idempotencyKey: 'fixed-sweep-key',
    submit: {},
  });

  // Stream outputs
  const streamOutputs: Record<string, unknown> = {};
  const books: OrderBookUpdate[] = [];
  const closeBook = sdk.watchOrderBook({ venue: 'Polymarket', marketId: 'M1' }, (u) =>
    books.push(u),
  );
  const bookSock = FakeSocket.last!;
  bookSock.emit({ type: 'snapshot', venue: 'polymarket', marketId: 'M1', data: makeBook(0.45) });
  bookSock.emit({ type: 'update', venue: 'Polymarket', marketId: 'M1', data: makeBook(0.46) });
  bookSock.emit({ type: 'update', venue: 'polymarket', marketId: 'M2', data: makeBook(0.99) });
  closeBook();
  streamOutputs.orderBook = { sent: bookSock.sent, books };

  const allBooks: OrderBookUpdate[] = [];
  const closeAll = sdk.watchAllOrderBooks({ venues: ['Polymarket-Mux', 'Hyperliquid'] }, (u) =>
    allBooks.push(u),
  );
  const allSock = FakeSocket.last!;
  allSock.emit({ type: 'update', venue: 'polymarket-mux', marketId: 'A', data: makeBook(0.4) });
  allSock.emit({ type: 'update', venue: 'Hyperliquid', marketId: 'B', data: makeBook(0.5) });
  allSock.emit({ type: 'update', venue: 'rain', marketId: 'C', data: makeBook(0.6) });
  closeAll();
  streamOutputs.allBooks = { sent: allSock.sent, allBooks };

  const trades: TradeUpdate[] = [];
  const closeTrades = sdk.watchTrades({ venue: 'Polymarket', marketId: 'T1', status: 'all' }, (u) =>
    trades.push(u),
  );
  const tradeSock = FakeSocket.last!;
  tradeSock.emit({
    type: 'trade',
    venue: 'polymarket',
    marketId: 'T1',
    data: makeTrade('t1', 0.5),
  });
  tradeSock.emit({
    type: 'trade',
    venue: 'polymarket',
    marketId: 'T1',
    provenance: 'mempool',
    status: 'pending',
    seenAt: '2026-10-06T00:00:01Z',
    data: makeTrade('t2', 0.51),
  });
  tradeSock.emit({
    type: 'trade',
    venue: 'polymarket',
    marketId: 'T1',
    provenance: 'mempool',
    status: 'confirmed',
    blockNumber: 80_000_000,
    data: makeTrade('t2', 0.51),
  });
  closeTrades();
  streamOutputs.trades = { sent: tradeSock.sent, trades };

  const prices: PriceUpdate[] = [];
  const closePrices = sdk.watchPrices(
    { venue: 'Rain', marketId: 'R1', marketAddress: '0x123' },
    (u) => prices.push(u),
  );
  const priceSock = FakeSocket.last!;
  const priceFrame: StreamPriceFrame = {
    provider: 'rain',
    marketId: 'R1',
    marketAddress: '0x123',
    prices: [{ choiceIndex: 0, label: 'Yes', price01: 0.61, rawPrice: '610000000000000000' }],
    triggeredBy: null,
    asOfISO: '2026-10-06T00:00:00.000Z',
  };
  priceSock.emit({
    type: 'price',
    venue: 'rain',
    marketId: 'R1',
    marketAddress: '0x123',
    data: priceFrame,
  });
  closePrices();
  streamOutputs.prices = { sent: priceSock.sent, prices };

  const tickers: FeedTicker[] = [];
  const closeTicker = sdk.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT' }, (t) =>
    tickers.push(t),
  );
  const tickerSock = FakeSocket.last!;
  tickerSock.emit({
    type: 'feedTicker',
    feed: 'binance',
    symbol: 'BTC/USDT',
    data: { symbol: 'BTC/USDT', last: 65123.45, asOf: '2026-10-06T00:00:00.000Z' },
  });
  closeTicker();
  streamOutputs.tickers = { sent: tickerSock.sent, tickers };

  const arbs: ArbitrageUpdate[] = [];
  const arbErrors: StreamErrorFrame[] = [];
  const closeArb = sdk.watchArbitrage((u) => arbs.push(u), {
    onError: (e) => arbErrors.push(e),
  });
  const arbSock = FakeSocket.last!;
  const r1 = makeAssessment('cl:1', 5.2);
  const r2 = makeAssessment('cl:2', 3.4);
  const r2Updated = makeAssessment('cl:2', 4.9);
  const r3 = makeAssessment('cl:3', 2.1);
  const legacy: StreamArbitrageFrame = {
    exchange: 'router',
    computedAt: '2026-10-06T11:59:50.000Z',
    publishedAt: '2026-10-06T11:59:50.100Z',
    intervalMs: 3_000,
    heartbeatMs: 30_000,
    contracts: 100,
    limit: 1,
    rows: [r1],
  };
  arbSock.emit({ type: 'arbitrage', data: legacy });
  arbSock.emit(makeSnapshotPart(10, 1, 2, [r1], 2));
  arbSock.emit(makeSnapshotPart(10, 2, 2, [r2], 2));
  arbSock.emit(makeDeltaPart(11, 1, 1, [r2Updated, r3], ['cl:1'], 2));
  arbSock.emit({ type: 'error', code: 'PLAN_UPGRADE_REQUIRED', message: 'upgrade' });
  closeArb();
  streamOutputs.arbitrage = { sent: arbSock.sent, arbs, arbErrors };

  const transcript = { calls, results, streamOutputs };
  const digest = createHash('sha256').update(JSON.stringify(transcript)).digest('hex');
  return { digest, transcript };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('SDK client hot-path golden parity', () => {
  it('matches the exact pre-optimization golden SHA-256 digest across all hot paths', async () => {
    const { digest } = await runGoldenCorpus();
    expect(digest).toBe(EXPECTED_GOLDEN_DIGEST);
  });
});

describe('SDK client hot-path deterministic work reduction', () => {
  it('eliminates redundant toLowerCase calls on lowercase WebSocket stream frames', () => {
    const sdk = makeClient();
    const receivedBooks: OrderBookUpdate[] = [];
    const closeBook = sdk.watchOrderBook({ venue: 'Polymarket', marketId: 'M1' }, (u) =>
      receivedBooks.push(u),
    );
    const bookSock = FakeSocket.last!;

    const receivedAll: OrderBookUpdate[] = [];
    const closeAll = sdk.watchAllOrderBooks({ venues: ['Polymarket-Mux', 'Hyperliquid'] }, (u) =>
      receivedAll.push(u),
    );
    const allSock = FakeSocket.last!;

    const receivedTrades: TradeUpdate[] = [];
    const closeTrades = sdk.watchTrades({ venue: 'Polymarket', marketId: 'T1' }, (u) =>
      receivedTrades.push(u),
    );
    const tradeSock = FakeSocket.last!;

    const receivedPrices: PriceUpdate[] = [];
    const closePrices = sdk.watchPrices(
      { venue: 'Rain', marketId: 'R1', marketAddress: '0x1' },
      (u) => receivedPrices.push(u),
    );
    const priceSock = FakeSocket.last!;

    const receivedTickers: FeedTicker[] = [];
    const closeTickers = sdk.watchFeedTicker({ feed: 'binance', symbol: 'BTC/USDT' }, (t) =>
      receivedTickers.push(t),
    );
    const tickerSock = FakeSocket.last!;

    const bookMsg = JSON.stringify({
      type: 'update',
      venue: 'polymarket',
      marketId: 'M1',
      data: makeBook(0.5),
    });
    const allMsg = JSON.stringify({
      type: 'update',
      venue: 'polymarket-mux',
      marketId: 'M9',
      data: makeBook(0.5),
    });
    const tradeMsg = JSON.stringify({
      type: 'trade',
      venue: 'polymarket',
      marketId: 'T1',
      data: makeTrade('t-hot', 0.5),
    });
    const priceMsg = JSON.stringify({
      type: 'price',
      venue: 'rain',
      marketId: 'R1',
      marketAddress: '0x1',
      data: {
        provider: 'rain',
        marketId: 'R1',
        marketAddress: '0x1',
        prices: [],
        triggeredBy: null,
        asOfISO: '2026-10-06T00:00:00.000Z',
      },
    });
    const tickerMsg = JSON.stringify({
      type: 'feedTicker',
      feed: 'binance',
      symbol: 'BTC/USDT',
      data: { symbol: 'BTC/USDT', last: 65000, asOf: '2026-10-06T00:00:00.000Z' },
    });

    // Establish subscription acceptance first so stream-reconnect does not run settle() during burst.
    bookSock.emitRaw(bookMsg);
    allSock.emitRaw(allMsg);
    allSock.emit({ type: 'subscribed', channel: 'orderbook:all', venue: 'hyperliquid' });
    tradeSock.emitRaw(tradeMsg);
    priceSock.emitRaw(priceMsg);
    tickerSock.emitRaw(tickerMsg);

    const toLowerSpy = jest.spyOn(String.prototype, 'toLowerCase');
    for (let i = 0; i < 40; i++) {
      bookSock.emitRaw(bookMsg);
      allSock.emitRaw(allMsg);
      tradeSock.emitRaw(tradeMsg);
      priceSock.emitRaw(priceMsg);
      tickerSock.emitRaw(tickerMsg);
    }
    expect(toLowerSpy).toHaveBeenCalledTimes(0);
    expect(receivedBooks).toHaveLength(41);
    expect(receivedAll).toHaveLength(41);
    expect(receivedTrades).toHaveLength(41);
    expect(receivedPrices).toHaveLength(41);
    expect(receivedTickers).toHaveLength(41);

    closeBook();
    closeAll();
    closeTrades();
    closePrices();
    closeTickers();
  });

  it('parses each watchArbitrage message strictly once and avoids filter/flatMap rebuilds', () => {
    const sdk = makeClient();
    const updates: ArbitrageUpdate[] = [];
    const errors: StreamErrorFrame[] = [];
    const close = sdk.watchArbitrage((u) => updates.push(u), {
      onError: (e) => errors.push(e),
    });
    const sock = FakeSocket.last!;

    const errRaw = JSON.stringify({ type: 'error', code: 'NOT_SUPPORTED', message: 'nope' });
    const ackRaw = JSON.stringify({ type: 'subscribed', channel: 'arbitrage' });
    const parseSpy = jest.spyOn(JSON, 'parse');
    for (let i = 0; i < 25; i++) {
      sock.emitRaw(errRaw);
      sock.emitRaw(ackRaw);
    }
    // 50 incoming non-arbitrage frames -> exactly 50 JSON.parse calls (previously 100).
    expect(parseSpy).toHaveBeenCalledTimes(50);
    expect(errors).toHaveLength(25);
    parseSpy.mockRestore();

    const rows = Array.from({ length: 100 }, (_, idx) =>
      makeAssessment(`cl:${idx}`, 1 + idx * 0.01),
    );
    const flatMapSpy = jest.spyOn(Array.prototype, 'flatMap');
    const filterSpy = jest.spyOn(Array.prototype, 'filter');

    sock.emit(makeSnapshotPart(1, 1, 2, rows.slice(0, 50), 100));
    sock.emit(makeSnapshotPart(1, 2, 2, rows.slice(50), 100));
    for (let seq = 2; seq <= 21; seq++) {
      sock.emit(makeDeltaPart(seq, 1, 1, [makeAssessment(`cl:${seq}`, 5 + seq)], [], 100));
    }

    expect(updates).toHaveLength(21);
    expect(updates[20]!.rows).toHaveLength(100);
    expect(flatMapSpy).toHaveBeenCalledTimes(0);
    expect(filterSpy).toHaveBeenCalledTimes(0);
    close();
  });

  it('avoids RegExp.exec and Array.flatMap during bounded catalog page verification', async () => {
    const after = '2026-10-05T00:00:00.000Z';
    const before = '2026-10-07T00:00:00.000Z';
    const markets = Array.from({ length: 100 }, (_, i) => ({
      marketId: `m-${i}`,
      resolutionDate: '2026-10-06T12:34:56.789Z',
    }));
    const events = Array.from({ length: 20 }, (_, i) => ({
      id: `e-${i}`,
      markets: markets.slice(0, 5),
    }));
    const { fn } = fakeFetch(
      ok(markets.slice(0, 1), { meta: { closeAfter: after, closeBefore: before } }),
      ok(markets, { meta: { closeAfter: after, closeBefore: before } }),
      ok(events, { meta: { closeAfter: after, closeBefore: before } }),
    );
    const sdk = makeClient(fn);

    const execSpy = jest.spyOn(RegExp.prototype, 'exec');
    const flatMapSpy = jest.spyOn(Array.prototype, 'flatMap');

    await sdk.polymarket.fetchMarkets({ closeAfter: after, closeBefore: before });
    const singleRowExecCalls = execSpy.mock.calls.length;
    execSpy.mockClear();

    const marketPage = await sdk.polymarket.fetchMarkets({
      closeAfter: after,
      closeBefore: before,
    });
    const hundredRowExecCalls = execSpy.mock.calls.length;
    execSpy.mockClear();

    const eventPage = await sdk.router.fetchEvents({ closeAfter: after, closeBefore: before });
    const hundredEventMemberExecCalls = execSpy.mock.calls.length;

    expect(marketPage).toHaveLength(100);
    expect(eventPage).toHaveLength(20);
    // Zero RegExp.exec calls per canonical ISO row: 100 rows and 100 event members match 1 row
    // (only http.ts header validation runs RegExp; previously 420 total calls on 200 rows).
    expect(hundredRowExecCalls).toBe(singleRowExecCalls);
    expect(hundredEventMemberExecCalls).toBe(singleRowExecCalls);
    expect(flatMapSpy).toHaveBeenCalledTimes(0);
  });

  it('avoids per-key array-includes scans in sports queries and repeated encodeURIComponent calls', async () => {
    const responses = Array.from({ length: 26 }, (_, idx) => {
      if (idx === 0) return ok({ sports: [] }, { meta: SPORTS_META });
      if (idx === 1) {
        return ok([], {
          meta: SPORTS_SCREEN_META,
          page: { limit: 10, hasMore: false, nextCursor: null },
        });
      }
      if (idx === 2) return ok([], { meta: SPORTS_FIXTURE_META });
      if (idx === 3) {
        return ok(
          { fixtureId: 'fx-1', series: [] },
          {
            meta: {
              asOf: '2026-10-06T12:00:00.000Z',
              from: '2026-10-06T10:00:00.000Z',
              to: '2026-10-06T12:00:00.000Z',
              interval: '5m',
              priceBasis: 'best_ask',
              retentionDays: 90,
              truncated: false,
              degraded: false,
            },
          },
        );
      }
      if (idx < 14) return ok([]);
      if (idx < 20) return ok({ executionId: 'ex-1' });
      return ok({ symbol: 'BTC/USDT', last: 65000 });
    });
    const { fn } = fakeFetch(...responses);
    const sdk = makeClient(fn);

    const includesSpy = jest.spyOn(Array.prototype, 'includes');
    await sdk.fetchSportsFacets({ sport: 'soccer', competition: 'epl' });
    await sdk.fetchSportsScreen({
      status: ['live'],
      venues: ['kalshi', 'polymarket'],
      avgWeights: { kalshi: 1, polymarket: 1 },
    });
    await sdk.compareFixturePrices({
      fixtureId: 'fx-1',
      venues: ['kalshi'],
      avgWeights: { kalshi: 1 },
    });
    await sdk.fetchFixturePriceHistory({ fixtureId: 'fx-1', venues: ['kalshi'] });
    expect(includesSpy).toHaveBeenCalledTimes(0);
    includesSpy.mockRestore();

    const encodeSpy = jest.spyOn(globalThis, 'encodeURIComponent');
    for (let i = 0; i < 10; i++) {
      await sdk.polymarket.fetchMarkets();
    }
    expect(encodeSpy).toHaveBeenCalledTimes(0);

    for (let i = 0; i < 6; i++) {
      await sdk.exec.fetchOrder({ venue: 'kalshi', executionId: 'ex1' });
    }
    // 1 call for cached venue 'kalshi' + 6 calls for executionId = 7 (previously 12).
    expect(encodeSpy).toHaveBeenCalledTimes(7);

    encodeSpy.mockClear();
    for (let i = 0; i < 6; i++) {
      await sdk.feeds.fetchTicker({ feed: 'binance', symbol: 'BTC/USDT' });
    }
    // 1 call for cached feed 'binance' (previously 6).
    expect(encodeSpy).toHaveBeenCalledTimes(1);
  });

  it('halves String.prototype.trim calls in cancelAllOrders across open orders', async () => {
    const orders = Array.from({ length: 20 }, (_, i) => ({
      executionId: `ex-${i}`,
      intent: 'order',
      status: 'submitted',
      unsigned: { marketSlug: 'slug-1', owner: '0xAbCd' },
    }));
    const { fn } = fakeFetch(
      ok(orders),
      ok({ executionId: 'bc-1', venue: 'limitless', intent: 'cancel', status: 'canceled' }),
    );
    const sdk = makeClient(fn);
    const trimSpy = jest.spyOn(String.prototype, 'trim');
    await sdk.exec.cancelAllOrders({ venue: 'limitless', marketSlug: 'slug-1' });
    // 1 for params.marketSlug + 20 for limitlessMarketSlug + 20 for limitlessOwner + 1 remaining check
    // Original called trim 98 times (4x per order = 80+); client perf cut this to 58, and
    // signers/venue-accounts perf eliminated 16 more redundant trim calls down to 42.
    expect(trimSpy).toHaveBeenCalledTimes(42);
  });
});

describe('SDK client boundary and fail-closed checks', () => {
  it('handles Unicode and control-char whitespace in event search profiles and rejects blank values', async () => {
    const searchMeta = {
      searchProfile: 'event-keyword-full-v1',
      searchCorpus: 'member-question-title-v1',
      searchMode: 'lexical',
      searchMatch: 'word',
      query: 'fed rate',
      searchSynonymsRevision: 'search-synonyms-v1',
      aggregateScope: 'eligible-members-v1',
      aggregatePolicy: 'all-known-compatible-units-v1',
      representativePolicy: 'full-group-price-volume-liquidity-v1',
      sort: 'volume',
      sortDir: 'desc',
      undated: 'include',
      pagination: 'mutable-offset',
    };
    const { fn } = fakeFetch(
      ok([], { meta: searchMeta, page: { nextCursor: null } }),
      ok([], { meta: { ...searchMeta, query: '' }, page: { nextCursor: null } }),
      ok(
        [
          {
            id: 'e-bad-rep',
            markets: [{ marketId: '\u00a0\u001f\u2003' }],
            catalogSummary: {
              scope: 'eligible-members-v1',
              membershipComplete: true,
              representativeMarketId: '\u00a0\u001f\u2003',
            },
          },
        ],
        { meta: searchMeta, page: { nextCursor: null } },
      ),
    );
    const sdk = makeClient(fn);
    const good = await sdk.router.fetchEvents({
      searchProfile: 'event-keyword-full-v1',
      query: '\u00a0\u001cFED\u001f\u2003rate\u3000',
    });
    expect(good.meta?.query).toBe('fed rate');

    await expect(
      sdk.router.fetchEvents({
        searchProfile: 'event-keyword-full-v1',
        query: '\u00a0\u001c\u2003',
      }),
    ).rejects.toMatchObject({ code: 'EVENT_SEARCH_PROFILE_IGNORED' });

    await expect(
      sdk.router.fetchEvents({
        searchProfile: 'event-keyword-full-v1',
        query: 'fed rate',
      }),
    ).rejects.toMatchObject({ code: 'EVENT_SEARCH_PROFILE_IGNORED' });
  });

  it('rejects blank and Unicode-whitespace IDs and keys before any HTTP or socket call', async () => {
    const { fn, calls } = fakeFetch();
    const sdk = makeClient(fn);
    for (const blank of ['', '   ', '\t\n', '\u00a0\u2003\u3000']) {
      await expect(sdk.fetchSportsFixture(blank)).rejects.toBeInstanceOf(ValidationError);
      await expect(sdk.compareFixturePrices({ fixtureId: blank })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(sdk.fetchFixturePriceHistory({ fixtureId: blank })).rejects.toBeInstanceOf(
        ValidationError,
      );
      await expect(
        sdk.exec.cancelAllOrders({ venue: 'limitless', marketSlug: blank }),
      ).rejects.toMatchObject({ code: 'INVALID_MARKET_SLUG' });
      await expect(
        sdk.exec.cancelOrdersByMarket({ venue: 'polymarket', marketId: blank, submit: {} }),
      ).rejects.toMatchObject({ code: 'INVALID_MARKET_ID' });
      await expect(
        sdk.placePaperOrder({
          venue: 'polymarket',
          marketId: 'm1',
          outcomeId: 'o1',
          side: 'buy',
          size: 1,
          price: 0.5,
          idempotencyKey: blank,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
    }
    const blankKeyClient = makeClient(fn, ' \t\u00a0 ');
    expect(() => blankKeyClient.watchOrderBook({ venue: 'polymarket', marketId: 'm1' })).toThrow(
      PredictefyError,
    );
    expect(calls).toHaveLength(0);
  });

  it('enforces calendar and epoch close-bound edges identically to the server canonicalizer', async () => {
    const validCases: Array<[string, string]> = [
      ['0001-01-01T00:00:00.000Z', '0001-01-01T00:00:00.000Z'],
      ['0000-12-31T23:00:00-02:00', '0001-01-01T01:00:00.000Z'],
      ['9999-12-31T23:59:59.999Z', '9999-12-31T23:59:59.999Z'],
      ['2024-02-29T12:00:00Z', '2024-02-29T12:00:00.000Z'],
      ['2000-02-29', '2000-02-29T00:00:00.000Z'],
      ['-62135596800000', '0001-01-01T00:00:00.000Z'],
    ];
    for (const [input, echo] of validCases) {
      const { fn } = fakeFetch(ok([], { meta: { closeAfter: echo } }));
      const page = await makeClient(fn).router.fetchMarkets({ closeAfter: input });
      expect(page.meta?.closeAfter).toBe(echo);
    }

    const invalidCases = [
      '0000-12-31T23:59:59.999Z',
      '2026-02-29T00:00:00Z',
      '1900-02-29T00:00:00Z',
      '2026-10-06T24:00:00Z',
      '2026-10-06T00:00:00+24:00',
      '12345',
      '-0',
      '-62135596800001',
      '253402300800000',
    ];
    for (const bad of invalidCases) {
      const { fn } = fakeFetch(ok([], { meta: { closeAfter: '2026-10-05T00:00:00.000Z' } }));
      await expect(makeClient(fn).router.fetchMarkets({ closeAfter: bad })).rejects.toMatchObject({
        code: 'CLOSE_BOUNDS_IGNORED',
      });
    }
  });

  it('fails closed on malformed responses, null/undefined fields, and bad arbitrage frames', async () => {
    const { fn } = fakeFetch(
      ok({ not: 'an array' }),
      ok([], { meta: 'bad-meta' }),
      ok([], { nextCursor: 12345 }),
      ok([null], { meta: { closeAfter: '2026-10-05T00:00:00.000Z' } }),
      ok([]),
      ok([]),
      ok([], { meta: SPORTS_SCREEN_META, page: { limit: 10, hasMore: false, nextCursor: null } }),
      ok([{ executionId: 'ex-null', intent: 'order', status: 'submitted', unsigned: null }]),
    );
    const sdk = makeClient(fn);

    await expect(sdk.polymarket.fetchMarkets()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(sdk.polymarket.fetchMarkets()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(sdk.polymarket.fetchMarkets()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(
      sdk.polymarket.fetchMarkets({ closeAfter: '2026-10-05T00:00:00.000Z' }),
    ).rejects.toMatchObject({ code: 'CLOSE_BOUNDS_IGNORED' });

    // Null params and undefined/null optional fields remain safe.
    const nullMarkets = await Reflect.apply(sdk.polymarket.fetchMarkets, sdk.polymarket, [null]);
    expect(Array.isArray(nullMarkets)).toBe(true);
    const nullEvents = await Reflect.apply(sdk.router.fetchEvents, sdk.router, [null]);
    expect(Array.isArray(nullEvents)).toBe(true);
    const emptyWeights = await Reflect.apply(sdk.fetchSportsScreen, sdk, [
      { venues: undefined, avgWeights: null },
    ]);
    expect(Array.isArray(emptyWeights)).toBe(true);
    const canceled = await sdk.exec.cancelAllOrders({ venue: 'limitless', marketSlug: 'slug-1' });
    expect(canceled).toEqual([]);

    // Malformed arbitrage frames and duplicate/mismatched v2 frames fail closed.
    const updates: ArbitrageUpdate[] = [];
    const close = sdk.watchArbitrage((u) => updates.push(u));
    const sock = FakeSocket.last!;
    sock.emitRaw('not-json');
    sock.emitRaw('null');
    sock.emitRaw(42);
    // Duplicate clusterId in snapshot must be rejected.
    sock.emit(makeSnapshotPart(1, 1, 1, [makeAssessment('dup', 1), makeAssessment('dup', 2)], 2));
    // Wrong limit in snapshot must be rejected.
    sock.emit(makeSnapshotPart(1, 1, 1, [makeAssessment('only', 1)], 2));
    expect(updates).toHaveLength(0);

    // Valid snapshot succeeds, then size-mismatched delta triggers awaitingSnapshot.
    sock.emit(makeSnapshotPart(1, 1, 1, [makeAssessment('ok-1', 2)], 1));
    expect(updates).toHaveLength(1);
    sock.emit(makeDeltaPart(2, 1, 1, [makeAssessment('ok-2', 3)], [], 1));
    // Delta left size 2 != limit 1 -> awaitingSnapshot, so delta 3 is ignored until snapshot 4.
    sock.emit(makeDeltaPart(3, 1, 1, [makeAssessment('ok-3', 4)], ['ok-2'], 1));
    expect(updates).toHaveLength(1);
    sock.emit(makeSnapshotPart(4, 1, 1, [makeAssessment('fresh', 5)], 1));
    expect(updates).toHaveLength(2);
    expect(updates[1]!.rows.map((r) => r.clusterId)).toEqual(['fresh']);
    close();
  });
});
