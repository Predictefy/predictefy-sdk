import { afterEach, jest } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FixturePriceHistoryResult, Predictefy } from '@predictefy/sdk';
import type { CliDependencies } from '../src/index.js';

type AsyncMock = jest.Mock<(...args: unknown[]) => Promise<unknown>>;
type SyncMock = jest.Mock<(...args: unknown[]) => unknown>;

interface MockSdk {
  client: Predictefy;
  exchange: {
    has: AsyncMock;
    fetchMarkets: AsyncMock;
    fetchMarketsPaginated: AsyncMock;
    fetchMarket: AsyncMock;
    fetchCategories: AsyncMock;
    fetchTags: AsyncMock;
    fetchEvents: AsyncMock;
    fetchEventsPaginated: AsyncMock;
    fetchEvent: AsyncMock;
    fetchEventMetadata: AsyncMock;
    fetchSeries: AsyncMock;
    fetchOrderBook: AsyncMock;
    fetchOrderBooks: AsyncMock;
    fetchTrades: AsyncMock;
    fetchOHLCV: AsyncMock;
    fetchArbitrage: AsyncMock;
    fetchLeaderboard: AsyncMock;
    fetchWalletProfile: AsyncMock;
    fetchWalletTrades: AsyncMock;
    fetchTraderTrades: AsyncMock;
    fetchHolders: AsyncMock;
    getExecutionPrice: AsyncMock;
    getExecutionPriceDetailed: AsyncMock;
    fetchMarketMatches: AsyncMock;
    fetchMatches: AsyncMock;
    fetchMatchedMarkets: AsyncMock;
    fetchMatchedPrices: AsyncMock;
    compareMarketPrices: AsyncMock;
    fetchHedges: AsyncMock;
    fetchMatchedMarketClusters: AsyncMock;
    fetchMatchedEventClusters: AsyncMock;
    fetchRelatedMarkets: AsyncMock;
    filterMarkets: AsyncMock;
    filterEvents: AsyncMock;
  };
  top: {
    fetchVenueMetrics: AsyncMock;
    fetchClusters: AsyncMock;
    fetchCluster: AsyncMock;
    fetchDiscrepancies: AsyncMock;
    qualifyDiscrepancy: AsyncMock;
    fetchTopTraders: AsyncMock;
    fetchSmartMoney: AsyncMock;
    fetchPortfolio: AsyncMock;
    fetchEventMatches: AsyncMock;
    fetchMappings: AsyncMock;
    executeSql: AsyncMock;
    fetchSportsFacets: AsyncMock;
    fetchSportsScreen: AsyncMock;
    fetchSportsCompetitions: AsyncMock;
    fetchSportsTeams: AsyncMock;
    fetchSportsFixtures: AsyncMock;
    fetchSportsFixture: AsyncMock;
    compareFixturePrices: AsyncMock;
    fetchFixturePriceHistory: AsyncMock;
    fetchSportsLaunches: AsyncMock;
  };
  webhooks: {
    create: AsyncMock;
    list: AsyncMock;
    delete: AsyncMock;
    deliveries: AsyncMock;
  };
  exec: {
    execListVenues: AsyncMock;
    buildOrder: AsyncMock;
    submitOrder: AsyncMock;
    cancelOrder: AsyncMock;
    modifyOrder: AsyncMock;
    fetchOrder: AsyncMock;
    refreshOrderStatus: AsyncMock;
    fetchOpenOrders: AsyncMock;
    fetchClosedOrders: AsyncMock;
    fetchAllOrders: AsyncMock;
    fetchMyTrades: AsyncMock;
    fetchPositions: AsyncMock;
    fetchBalance: AsyncMock;
  };
  account: {
    fetchCapabilities: AsyncMock;
    fetchSnapshot: AsyncMock;
    fetchBalances: AsyncMock;
    fetchPositions: AsyncMock;
    fetchOpenOrders: AsyncMock;
    fetchFills: AsyncMock;
  };
  funding: {
    getRequirements: AsyncMock;
    buildFundingSteps: AsyncMock;
    getTransferPlan: AsyncMock;
    getBridgeQuote: AsyncMock;
    getBridgeStatus: AsyncMock;
    createBridgeSession: AsyncMock;
    getBridgeSession: AsyncMock;
    updateBridgeSessionPayment: AsyncMock;
  };
  auth: { scopes: AsyncMock };
  billing: {
    checkout: AsyncMock;
    subscribe: AsyncMock;
    createBillingPortalSession: AsyncMock;
  };
  feeds: {
    list: AsyncMock;
    loadMarkets: AsyncMock;
    fetchTicker: AsyncMock;
    fetchTickers: AsyncMock;
    fetchOHLCV: AsyncMock;
    feedFetchOrderBook: AsyncMock;
    fetchOracleRound: AsyncMock;
    fetchOracleHistory: AsyncMock;
    fetchHistoricalPrices: AsyncMock;
  };
  watch: {
    watchOrderBook: SyncMock;
    watchTrades: SyncMock;
    watchPrices: SyncMock;
    watchFeedTicker: SyncMock;
    watchArbitrage: SyncMock;
  };
}

/** One armed Hyperliquid path — the default registry every trade test starts from. */
export const ARMED_HYPERLIQUID = {
  venue: 'hyperliquid',
  build: true,
  submit: true,
  cancel: true,
  modify: true,
  redeem: false,
  approveAgent: true,
  gating: { armed: true, artifactBounds: true, geoRestricted: false },
};

export function execVenue(venue: string, overrides: Record<string, unknown> = {}) {
  return { ...ARMED_HYPERLIQUID, venue, ...overrides };
}

// Keep a distinct real config for every invocation without queuing worker-pool
// jobs for each tiny setup and cleanup operation.
export function tradingHomes() {
  const homes: string[] = [];
  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });
  return (enabled = true) => {
    const root = mkdtempSync(join(tmpdir(), 'predictefy-cli-trading-'));
    homes.push(root);
    writeFileSync(join(root, 'config.toml'), `[trading]\nenabled = ${enabled}\n`);
    return root;
  };
}

export function mockSdk(): MockSdk {
  const exchange = lazyMocks({
    has: asyncMock({ fetchMarkets: true, fetchOrderBook: true }),
    fetchMarkets: asyncMock([]),
    fetchMarketsPaginated: asyncMock([]),
    fetchMarket: asyncMock({ marketId: 'm1', title: 'Market' }),
    fetchCategories: asyncMock([]),
    fetchTags: asyncMock([]),
    fetchEvents: asyncMock([]),
    fetchEventsPaginated: asyncMock([]),
    fetchEvent: asyncMock({ id: 'e1' }),
    fetchEventMetadata: asyncMock({ venue: 'kalshi', eventId: 'e1' }),
    fetchSeries: asyncMock([]),
    fetchOrderBook: asyncMock({ bids: [], asks: [] }),
    fetchOrderBooks: asyncMock({}),
    fetchTrades: asyncMock([]),
    fetchOHLCV: asyncMock([]),
    fetchArbitrage: asyncMock([]),
    fetchLeaderboard: asyncMock([]),
    fetchWalletProfile: asyncMock({ wallet: '0xabc' }),
    fetchWalletTrades: asyncMock([]),
    fetchTraderTrades: asyncMock([]),
    fetchHolders: asyncMock([]),
    getExecutionPrice: asyncMock(0.42),
    getExecutionPriceDetailed: asyncMock({ price: 0.42, levels: [] }),
    fetchMarketMatches: asyncMock([]),
    fetchMatches: asyncMock([]),
    fetchMatchedMarkets: asyncMock([]),
    fetchMatchedPrices: asyncMock([]),
    compareMarketPrices: asyncMock([]),
    fetchHedges: asyncMock([]),
    fetchMatchedMarketClusters: asyncMock([]),
    fetchMatchedEventClusters: asyncMock([]),
    fetchRelatedMarkets: asyncMock([]),
    filterMarkets: asyncMock([]),
    filterEvents: asyncMock([]),
  });
  const top = lazyMocks({
    fetchVenueMetrics: asyncMock({ venues: {} }),
    fetchClusters: asyncMock([]),
    fetchCluster: asyncMock({ clusterId: 'c1', members: [] }),
    fetchDiscrepancies: asyncMock([]),
    qualifyDiscrepancy: asyncMock({ clusterId: 'c1', checks: [] }),
    fetchTopTraders: asyncMock([]),
    fetchSmartMoney: asyncMock([]),
    fetchPortfolio: asyncMock({ address: '0xabc', venues: {} }),
    fetchEventMatches: asyncMock([]),
    fetchMappings: asyncMock([]),
    executeSql: asyncMock({ rows: [], fields: [], rowCount: 0, truncated: false }),
    fetchSportsFacets: asyncMock({ sports: [] }),
    fetchSportsScreen: asyncMock([]),
    fetchSportsCompetitions: asyncMock([]),
    fetchSportsTeams: asyncMock([]),
    fetchSportsFixtures: asyncMock([]),
    fetchSportsFixture: asyncMock({
      fixtureId: 'fx1',
      sport: 'soccer',
      competition: { id: 'epl', name: 'Premier League', timeZone: null },
      home: null,
      away: null,
      teams: [
        { id: 'ars', name: 'Arsenal' },
        { id: 'che', name: 'Chelsea' },
      ],
      kickoffAt: null,
      kickoffPrecision: 'date',
      eventDate: '2026-09-23',
      status: 'scheduled',
      venues: [],
      market: null,
      markets: [],
      unplaced: {},
    }),
    compareFixturePrices: asyncMock([]),
    // 2026-11-06: the static launch answer, empty by default.
    fetchSportsLaunches: asyncMock({
      generatedAt: '2026-11-06T19:00:00.000Z',
      disclosureVersion: '3',
      sports: [],
    }),
    fetchFixturePriceHistory: asyncMock({
      fixtureId: 'fx1',
      sport: 'soccer',
      // 2026-10-29: the SDK row now carries the launch status.
      launchStatus: 'preview',
      competition: { id: 'epl', name: 'Premier League', timeZone: null },
      home: null,
      away: null,
      teams: [
        { id: 'ars', name: 'Arsenal' },
        { id: 'che', name: 'Chelsea' },
      ],
      kickoffAt: null,
      kickoffPrecision: 'date',
      eventDate: '2026-09-23',
      status: 'scheduled',
      marketType: 'moneyline',
      period: 'full',
      lineTeam: null,
      line: null,
      lines: [null],
      movement: { open: null, close: null, current: null, changes: [] },
      closing: null,
      closingUnavailable: 'kickoff_not_exact',
      series: [],
      meta: {
        asOf: '2026-09-23T12:00:00.000Z',
        from: '2026-09-23T00:00:00.000Z',
        to: '2026-09-24T00:00:00.000Z',
        interval: '1h',
        priceBasis: 'best_ask',
        retentionDays: 90,
        truncated: false,
        degraded: false,
        degradedReason: null,
      },
    } satisfies FixturePriceHistoryResult),
  });
  const webhooks = lazyMocks({
    create: asyncMock({
      id: 'wh-1',
      url: 'https://hooks.example.com/predictefy',
      events: ['ingest.run.completed'],
      active: true,
      createdAt: '2026-08-02T00:00:00.000Z',
      secret: 'whsec_test',
    }),
    list: asyncMock([]),
    delete: asyncMock(undefined),
    deliveries: asyncMock({ deliveries: [], nextCursor: null }),
  });
  const execution = {
    executionId: 'exec-1',
    venue: 'hyperliquid',
    intent: 'order',
    status: 'built',
    unsigned: {
      venue: 'hyperliquid',
      nonce: 1,
      action: { type: 'order', orders: [{ a: 100000010, b: true }], grouping: 'na' },
      typedData: { domain: {}, types: {}, message: {} },
    },
    submittedArtifact: null,
    venueRef: null,
    notionalUsd: 4.2,
    feeEstimate: { amount: 0.01 },
    error: null,
  };
  const exec = lazyMocks({
    execListVenues: asyncMock([ARMED_HYPERLIQUID]),
    buildOrder: asyncMock(execution),
    submitOrder: asyncMock({ ...execution, status: 'submitted' }),
    cancelOrder: asyncMock({ ...execution, intent: 'cancel', status: 'submitted' }),
    modifyOrder: asyncMock({ ...execution, intent: 'modify', status: 'submitted' }),
    fetchOrder: asyncMock(execution),
    refreshOrderStatus: asyncMock(execution),
    fetchOpenOrders: asyncMock([]),
    fetchClosedOrders: asyncMock([]),
    fetchAllOrders: asyncMock([]),
    fetchMyTrades: asyncMock([]),
    fetchPositions: asyncMock([]),
    fetchBalance: asyncMock({ currency: 'USDC', balance: '0' }),
  });
  const account = lazyMocks({
    fetchCapabilities: asyncMock({ venue: 'kalshi', balances: true }),
    fetchSnapshot: asyncMock({ venue: 'kalshi', accountId: 'owner' }),
    fetchBalances: asyncMock({ rows: [], nextCursor: null, meta: undefined }),
    fetchPositions: asyncMock({ rows: [], nextCursor: null, meta: undefined }),
    fetchOpenOrders: asyncMock({ rows: [], nextCursor: null, meta: undefined }),
    fetchFills: asyncMock({ rows: [], nextCursor: null, meta: undefined }),
  });
  const funding = lazyMocks({
    getRequirements: asyncMock({ venue: 'polymarket', fundingClass: 'self_custodied' }),
    buildFundingSteps: asyncMock({ steps: [] }),
    getTransferPlan: asyncMock({ fromVenue: 'hyperliquid', toVenue: 'polymarket' }),
    getBridgeQuote: asyncMock({ paymentAction: 'transfer' }),
    getBridgeStatus: asyncMock({ status: 'PENDING' }),
    createBridgeSession: asyncMock({ sessionId: 'bs-1' }),
    getBridgeSession: asyncMock({ sessionId: 'bs-1', status: 'PENDING' }),
    updateBridgeSessionPayment: asyncMock({ success: true }),
  });
  const billing = lazyMocks({
    checkout: asyncMock({ url: 'https://checkout.stripe.com/pay/cs_test' }),
    subscribe: asyncMock({ url: 'https://checkout.stripe.com/pay/sub_test' }),
    createBillingPortalSession: asyncMock({ url: 'https://billing.stripe.com/p/session' }),
  });
  const feeds = lazyMocks({
    list: asyncMock([{ feed: 'binance' }]),
    loadMarkets: asyncMock({}),
    fetchTicker: asyncMock({ symbol: 'BTC/USDT', last: 1 }),
    fetchTickers: asyncMock({}),
    fetchOHLCV: asyncMock([]),
    feedFetchOrderBook: asyncMock(undefined),
    fetchOracleRound: asyncMock({ roundId: '1' }),
    fetchOracleHistory: asyncMock([]),
    fetchHistoricalPrices: asyncMock([]),
  });
  const auth = lazyMocks({ scopes: asyncMock({ scopes: ['read'] }) });
  const watch = {
    watchOrderBook: syncMock(),
    watchTrades: syncMock(),
    watchPrices: syncMock(),
    watchFeedTicker: syncMock(),
    watchArbitrage: syncMock(),
  };
  // Copy the getters so client and top share one call history without eagerly creating spies.
  const client = Object.defineProperties(
    {
      ...watch,
      router: exchange,
      exchange: jest.fn(() => exchange),
      webhooks,
      exec,
      account,
      funding,
      auth,
      billing,
      feeds,
    },
    Object.getOwnPropertyDescriptors(top),
  ) as unknown as Predictefy;
  return { client, exchange, top, webhooks, exec, account, funding, auth, billing, feeds, watch };
}

// A command usually touches only one or two of the SDK's methods. Keep every
// method enumerable for the no-calls assertions, with fresh spies per mockSdk().
function lazyMocks<T extends Record<string, () => AsyncMock>>(methods: T) {
  const mocks = {} as { [K in keyof T]: AsyncMock };
  for (const [name, create] of Object.entries(methods)) {
    let mock: AsyncMock | undefined;
    Object.defineProperty(mocks, name, {
      enumerable: true,
      get: () => (mock ??= create()),
    });
  }
  return mocks;
}

function asyncMock(value: unknown): () => AsyncMock {
  return () => jest.fn<(...args: unknown[]) => Promise<unknown>>(async () => value);
}

/** watch* verbs are synchronous and return their close() handle. */
function syncMock(): SyncMock {
  return jest.fn<(...args: unknown[]) => unknown>(() => () => undefined);
}

export function harness(
  client: Predictefy,
  overrides: Partial<CliDependencies> = {},
): { deps: CliDependencies; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    deps: {
      env: {},
      createClient: () => client,
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
      ...overrides,
    },
  };
}

export const statusFetch: typeof fetch = async () =>
  new Response('{"ok":true,"venues":[]}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
