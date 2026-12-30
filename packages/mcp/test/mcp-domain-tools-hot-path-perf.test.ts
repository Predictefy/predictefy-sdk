// Golden parity, deterministic work-reduction, and boundary proofs for all 6 MCP domain tool
// modules: data-tools, intel-tools, trade-tools, paper-tools, sports-tools, and platform-tools.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { apiError, callTool, connect, ok, type Rig } from './helpers.js';
import { incentivesFilter } from '../src/data-tools.js';
import { isLocalSigningVenue } from '../src/local-signer.js';
import {
  evaluateTradeDoctorRow,
  tradeDoctorReport,
  tradingEnvPresence,
} from '../src/platform-tools.js';
import type { ExecClient } from '../src/exec-client.js';

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

interface DoctorFixtureCase {
  name: string;
  scopes: string[] | 'unknown';
  names: string[];
  evmPrivateKey: boolean;
  row: unknown;
  expected: Record<string, unknown> | null;
}

function isDoctorFixtureList(value: unknown): value is DoctorFixtureCase[] {
  return Array.isArray(value);
}

const rawDoctorFixtures: unknown = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/trade-doctor.json', import.meta.url)), 'utf8'),
);
if (!isDoctorFixtureList(rawDoctorFixtures)) {
  throw new Error('Expected trade-doctor.json fixture array');
}
const DOCTOR_CASES: readonly DoctorFixtureCase[] = rawDoctorFixtures;

function makeFakeExec(): { client: ExecClient; log: Array<{ verb: string; input: unknown }> } {
  const log: Array<{ verb: string; input: unknown }> = [];
  const built = {
    executionId: '11111111-1111-1111-1111-111111111111',
    venue: 'polymarket',
    intent: 'order',
    status: 'built',
    unsigned: { kind: 'unsigned-order', structHash: '0xdeadbeef' },
    submittedArtifact: null,
    venueRef: null,
    notionalUsd: 25,
    feeEstimate: { bps: 100 },
    error: null,
  };
  const client: ExecClient = {
    build: async (input) => {
      log.push({ verb: 'build', input });
      return { ...built, venue: input.venue };
    },
    submit: async (input) => {
      log.push({ verb: 'submit', input });
      return { ...built, venue: input.venue, status: 'submitted', venueRef: 'v-1', fills: [] };
    },
    cancel: async (input) => {
      log.push({ verb: 'cancel', input });
      return { ...built, venue: input.venue, intent: 'cancel' };
    },
    modify: async (input) => {
      log.push({ verb: 'modify', input });
      return { ...built, venue: input.venue, intent: 'modify' };
    },
    refresh: async (input) => {
      log.push({ verb: 'refresh', input });
      return { ...built, venue: input.venue, status: 'submitted' };
    },
    listVenues: async () => {
      log.push({ verb: 'listVenues', input: undefined });
      return [DOCTOR_CASES[0]!.row];
    },
    getOrder: async (input) => {
      log.push({ verb: 'getOrder', input });
      return input.executionId === 'cancel-exec-1'
        ? { ...built, venue: input.venue, executionId: input.executionId, intent: 'cancel' }
        : { ...built, venue: input.venue, executionId: input.executionId };
    },
    listOrders: async (query) => {
      log.push({ verb: 'listOrders', input: query });
      return { data: [built], nextCursor: 'ord-next' };
    },
    listTrades: async (query) => {
      log.push({ verb: 'listTrades', input: query });
      return { data: [{ tradeId: 't-1' }], nextCursor: 'trd-next' };
    },
    listPositions: async (query) => {
      log.push({ verb: 'listPositions', input: query });
      return { data: [{ outcomeId: 'oc-1', size: 10 }], meta: { source: 'native' } };
    },
    getBalance: async (query) => {
      log.push({ verb: 'getBalance', input: query });
      return { usdc: '250.00' };
    },
  };
  return { client, log };
}

let rig: Rig | undefined;
afterEach(async () => {
  jest.restoreAllMocks();
  await rig?.close();
  rig = undefined;
});

async function runCall(
  activeRig: Rig,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string }> {
  const res = await callTool(activeRig.client, name, args);
  return { isError: res.isError, text: res.text };
}

// All 7 SHA-256 digests below were captured verbatim on unmodified base commit a2df37af27
// before applying any optimization edits to the 6 domain tool modules.
describe('golden parity across all 6 MCP domain tool modules', () => {
  it('pins all registered tool schemas and annotations bit-for-bit', async () => {
    const { client } = makeFakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const { tools } = await rig.client.listTools();
    const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
    expect(sorted.length).toBeGreaterThanOrEqual(70);
    expect(sha256(sorted)).toBe('cb7b6b8ec7463c532c1ae949e1cf767f6d64baad7abace3ddaf0fbfd3804011c');
  });

  it('pins data-tools golden outputs, wire requests, and refusals', async () => {
    const queue = [
      ok([{ slug: 'politics' }]),
      ok([{ slug: 'us-elections' }]),
      ok({ fetchMarkets: true }),
      ok({ eventId: 'ev-1', rules: 'official' }),
      ok([{ id: 'ser-1' }], { page: { limit: 10, hasMore: false } }),
      ok([{ id: 'ev-1', markets: [] }], { page: { limit: 10, offset: 0, hasMore: false } }),
      ok([{ marketId: 'mk-1' }], { page: { limit: 2, hasMore: false } }),
      ok({ 'oc-1': { bids: [], asks: [] }, 'oc-2': { bids: [], asks: [] } }),
      ok([{ id: 'binance' }]),
      ok({ 'BTC/USDT': { symbol: 'BTC/USDT' } }),
      ok({ symbol: 'BTC/USDT', last: 100000 }),
      ok({ 'BTC/USDT': { last: 100000 } }),
      ok([[1700000000000, 1, 2, 0.5, 1.5, 10]]),
      ok({ roundId: '1', answer: '100000' }),
      ok([{ roundId: '1', answer: '100000' }]),
      ok([{ ts: 1700000000, price: 100000 }]),
      ok({ resources: { balances: 'public' } }),
      ok({ balances: [] }),
      ok([{ asset: 'USDC', amount: '10' }], { meta: { totalCount: 1 }, nextCursor: null }),
      ok({ venue: 'polymarket', chain: 'polygon' }),
      ok({ status: 'DONE' }),
      ok({ totalUsd: 100 }),
      ok([{ venue: 'polymarket', marketId: 'mk-1', marketPk: 'pk-1' }]),
      ok([{ venue: 'polymarket', markets: 50 }]),
      ok({ rows: [{ n: 1 }] }),
    ];
    rig = await connect(queue, { enableTrade: false });
    const outputs: unknown[] = [];
    outputs.push([
      incentivesFilter(undefined),
      incentivesFilter('any'),
      incentivesFilter('liquidity'),
      incentivesFilter('liquidity,volume,points'),
    ]);
    const calls: Array<[string, Record<string, unknown>]> = [
      ['get_catalog_metadata', { kind: 'categories' }],
      ['get_catalog_metadata', { kind: 'tags', category: 'politics' }],
      ['get_catalog_metadata', { kind: 'capabilities', venue: 'polymarket' }],
      ['get_catalog_metadata', { kind: 'event-metadata', venue: 'kalshi', eventId: 'ev-1' }],
      [
        'get_catalog_metadata',
        { kind: 'series', query: 'fed', categories: 'macro,rates', limit: 10 },
      ],
      [
        'get_catalog_metadata',
        {
          kind: 'events',
          venues: 'polymarket,kalshi',
          eventAggregates: true,
          volume24hMin: 5,
          limit: 10,
        },
      ],
      [
        'get_catalog_metadata',
        {
          kind: 'markets',
          q: 'btc',
          venues: 'polymarket,kalshi',
          incentives: 'liquidity,volume',
          ids: 'polymarket:mk-1,kalshi:mk-2',
        },
      ],
      ['get_catalog_metadata', { kind: 'categories', eventAggregates: true }],
      ['get_catalog_metadata', { kind: 'events', marketId: 'm-1', incentives: 'any' }],
      ['get_catalog_metadata', { kind: 'series', sortDir: 'asc', venues: 'kalshi' }],
      ['get_catalog_metadata', { kind: 'markets', series: 's-1' }],
      ['get_orderbooks', { venue: 'polymarket', outcomeIds: 'oc-1, oc-2' }],
      ['get_feed_data', { kind: 'list' }],
      ['get_feed_data', { kind: 'list', limit: 5 }],
      ['get_feed_data', { kind: 'markets', feed: 'binance' }],
      ['get_feed_data', { kind: 'ticker', feed: 'binance', symbol: 'BTC/USDT' }],
      ['get_feed_data', { kind: 'tickers', feed: 'binance', symbols: 'BTC/USDT,ETH/USDT' }],
      [
        'get_feed_data',
        { kind: 'ohlcv', feed: 'binance', symbol: 'BTC/USDT', timeframe: '1h', since: 0, limit: 5 },
      ],
      ['get_feed_data', { kind: 'oracle-round', feed: 'chainlink', pair: 'BTC/USD' }],
      ['get_feed_data', { kind: 'oracle-history', feed: 'chainlink', pair: 'BTC/USD', limit: 5 }],
      [
        'get_feed_data',
        {
          kind: 'historical-prices',
          feed: 'chainlink',
          symbol: 'BTC/USD',
          fromTimestamp: 10,
          untilTimestamp: 20,
          limit: 5,
        },
      ],
      ['get_account', { venue: 'sxbet', kind: 'capabilities' }],
      ['get_account', { venue: 'sxbet', kind: 'snapshot', accountId: '0xabc' }],
      ['get_account', { venue: 'sxbet', kind: 'balances', accountId: '0xabc', limit: 10 }],
      ['get_funding', { kind: 'requirements', venue: 'polymarket' }],
      ['get_funding', { kind: 'requirements', venue: 'polymarket', txHash: '0x1' }],
      ['get_funding', { kind: 'bridge-status', txHash: '0x123', fromChain: '1' }],
      ['get_funding', { kind: 'bridge-status', txHash: '0x123', venue: 'polymarket' }],
      [
        'get_platform_metadata',
        { kind: 'portfolio', address: '0xabc', venues: 'polymarket,kalshi' },
      ],
      [
        'get_platform_metadata',
        { kind: 'mappings', pairs: [{ venue: 'polymarket', marketId: 'mk-1' }] },
      ],
      ['get_platform_metadata', { kind: 'venue-metrics', venue: 'polymarket' }],
      ['run_sql', { query: 'SELECT 1' }],
    ];
    for (const [name, args] of calls) {
      outputs.push(await runCall(rig, name, args));
    }
    const wire = rig.calls.map((c) => ({ method: c.method, url: c.url, body: c.body }));
    expect(sha256({ outputs, wire })).toBe(
      'e02f058e8914a2b7953e32854424ae10fa75cf3dc6a57e8ccf874d2563681035',
    );
  });

  it('pins intel-tools golden outputs, wire requests, and refusals', async () => {
    const queue = [
      ok([{ marketId: 'mk-1', similarity: 0.92 }]),
      ok([{ clusterId: 'ev-c1' }]),
      ok([{ marketId: 'mk-2', relation: 'subset' }]),
      ok([{ venueA: 'polymarket', venueB: 'kalshi' }]),
      ok([{ venueA: 'polymarket', venueB: 'kalshi' }], {
        meta: { pairVenues: ['kalshi', 'polymarket'] },
      }),
      ok([{ venueA: 'polymarket', venueB: 'limitless' }], {
        meta: { pairVenues: ['kalshi', 'polymarket', 'limitless'] },
      }),
      ok([], { meta: { pairVenues: ['kalshi'] } }),
      ok([{ venueA: 'kalshi', venueB: 'limitless' }], {
        meta: { pairVenues: ['kalshi', 'polymarket'] },
      }),
      ok([{ venue: 'kalshi', price: 0.45 }]),
      ok([{ venue: 'polymarket', price: 0.55 }]),
      ok([{ clusterId: 'cl-1' }]),
      ok({ clusterId: 'cl-1', members: [] }),
      ok([{ clusterId: 'cl-m1' }]),
      ok([{ clusterId: 'cl-e1' }]),
      ok([{ clusterId: 'cl-d1' }]),
      ok({ clusterId: 'cl-d1', executable: false }),
      ok(
        [
          { clusterId: 'a-blank', asOf: '   ' },
          { clusterId: 'a-bad', asOf: 'not-a-date' },
          { clusterId: 'a-2', asOf: ' 2026-10-02T00:00:00.000Z ' },
          { clusterId: 'a-null', asOf: null },
        ],
        { nextCursor: 'arb-p2' },
      ),
      ok(
        [
          { clusterId: 'a-1', asOf: '2026-10-01T00:00:00.000Z' },
          { clusterId: 'a-3', asOf: '2026-09-01T00:00:00.000Z' },
        ],
        { nextCursor: 'arb-p3' },
      ),
      ok([], { nextCursor: 'arb-loop' }),
    ];
    rig = await connect(queue, { enableTrade: false });
    const outputs: unknown[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [
      ['get_matches', { marketId: 'polymarket:mk-1', minSimilarity: 0.8, limit: 5 }],
      ['get_matches', { scope: 'event', eventId: 'kalshi:ev-1', limit: 5 }],
      ['get_matches', { scope: 'related', marketId: 'mk-1', relations: 'subset' }],
      ['get_matches', { scope: 'event', marketId: 'mk-1', sort: 'similarity' }],
      ['get_matched_markets', { minDifference: 0.05 }],
      ['get_matched_markets', { pairVenues: 'kalshi, polymarket, kalshi' }],
      ['get_matched_markets', { pairVenues: 'kalshi, polymarket, limitless' }],
      ['get_matched_markets', { pairVenues: 'kalshi, polymarket' }],
      ['get_matched_markets', { pairVenues: 'kalshi, polymarket' }],
      ['compare_market_prices', { marketId: 'mk-1', live: true }],
      ['compare_market_prices', { kind: 'hedges', marketId: 'mk-1' }],
      ['get_clusters', { category: 'politics', limit: 5 }],
      ['get_clusters', { clusterId: 'cl-1' }],
      ['get_clusters', { clusterId: 'cl-1', limit: 5 }],
      ['get_clusters', { kind: 'market', venues: 'polymarket,kalshi', sort: 'volume' }],
      ['get_clusters', { kind: 'event', eventId: 'kalshi:ev-1', sort: 'spread' }],
      ['get_clusters', { kind: 'canonical', venues: 'kalshi' }],
      ['get_discrepancies', { category: 'politics', expand_markets: true, limit: 5 }],
      ['get_discrepancies', { clusterId: 'cl-d1', size: 100, venues: 'polymarket,kalshi' }],
      ['get_discrepancies', { tags: 'elections' }],
      ['get_arbitrage', { limit: 3, contracts: 50 }],
      ['get_arbitrage', { cursor: 'arb-loop', limit: 5 }],
    ];
    for (const [name, args] of calls) {
      outputs.push(await runCall(rig, name, args));
    }
    const wire = rig.calls.map((c) => ({ method: c.method, url: c.url }));
    expect(sha256({ outputs, wire })).toBe(
      '15111205bb3874048ac41b4cb90bd20e7f08871226c1d89def3ace5f3d9a0fe3',
    );
  });

  it('pins trade-tools golden outputs, exec calls, and guardrails', async () => {
    const { client, log } = makeFakeExec();
    const queue = [
      ok({
        bids: [{ price: 0.4, size: 100 }],
        asks: [{ price: 0.6, size: 100 }],
        asOf: '2026-12-21T03:10:00.000Z',
        provenance: { source: 'venue-rest' },
      }),
      ok({ price: 0.6, filledAmount: 20, fullyFilled: true }),
      ok({ bids: [{ price: 0.4, size: 100 }], asks: [{ price: 0.6, size: 100 }] }),
      ok({ price: 0.6, filledAmount: 10, fullyFilled: true }),
      ok({ legs: [] }),
      ok({ quoteId: 'q-1' }),
      ok({ sessionId: 's-1', status: 'pending' }),
      ok({ steps: [] }),
      ok({ sessionId: 's-2', paymentAction: 'signAndSendTransaction' }),
      ok({ sessionId: 's-2', recorded: true }),
    ];
    rig = await connect(queue, {
      enableTrade: true,
      execClient: client,
      venueCredentialEnv: { PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'cred-secret-val' },
    });
    const outputs: unknown[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [
      ['exec_quote', { venue: 'polymarket', outcomeId: 'oc-1', side: 'buy', size: 20 }],
      ['exec_quote', { venue: 'polymarket', outcomeId: 'oc-2', side: 'buy', size: 10 }],
      [
        'exec_prepare',
        { venue: 'polymarket', idempotencyKey: '  idem-1  ', order: { price: 0.5, size: 10 } },
      ],
      ['exec_prepare', { venue: 'polymarket', idempotencyKey: 'bad\nkey', order: {} }],
      [
        'exec_submit',
        {
          venue: 'polymarket',
          idempotencyKey: 'idem-2',
          executionId: 'ex-1',
          signature: '0xsig123',
        },
      ],
      [
        'exec_submit',
        { venue: 'polymarket', idempotencyKey: 'idem-3', executionId: 'cancel-exec-1' },
      ],
      [
        'exec_submit',
        {
          venue: 'polymarket',
          idempotencyKey: 'idem-4',
          executionId: 'ex-1',
          signature: '0xsig456',
          owner: '0xowner',
          safeAddress: '0xsafe',
          confirm: true,
        },
      ],
      ['exec_orders', { venue: 'polymarket', kind: 'order', executionId: 'ex-1' }],
      ['exec_orders', { venue: 'polymarket', kind: 'list', status: 'open', limit: 10 }],
      ['exec_orders', { venue: 'polymarket', kind: 'trades', limit: 10 }],
      ['exec_orders', { venue: 'polymarket', kind: 'positions', owner: '0xowner', filter: 'open' }],
      ['exec_orders', { venue: 'polymarket', kind: 'balance', owner: '0xowner', marketId: 'mk-1' }],
      ['exec_orders', { venue: 'polymarket', kind: 'positions', limit: 5 }],
      ['exec_orders', { venue: 'polymarket', kind: 'balance', marketId: 'mk-1' }],
      [
        'exec_refresh',
        { venue: 'polymarket', executionId: 'ex-1', idempotencyKey: 'idem-r1', owner: '0xowner' },
      ],
      ['exec_refresh', { venue: 'polymarket', executionId: 'ex-1', idempotencyKey: '   ' }],
      ['exec_cancel', { venue: 'polymarket', executionId: 'ex-1', idempotencyKey: 'idem-c1' }],
      [
        'exec_modify',
        {
          venue: 'polymarket',
          executionId: 'ex-1',
          idempotencyKey: 'idem-m1',
          order: { price: 0.55, size: 5 },
        },
      ],
      [
        'get_funding_artifacts',
        {
          kind: 'transfer-plan',
          fromVenue: 'hyperliquid',
          toVenue: 'polymarket',
          amount: '10.5',
          owner: '0xowner',
          slippage: '0.01',
        },
      ],
      [
        'get_funding_artifacts',
        {
          kind: 'bridge-quote',
          fromChain: '1',
          fromToken: '0xusdc',
          fromAmount: '1000000',
          fromAddress: '0xowner',
          toVenue: 'polymarket',
        },
      ],
      ['get_funding_artifacts', { kind: 'bridge-session', sessionId: 's-1' }],
      ['prepare_funding', { kind: 'steps', venue: 'polymarket', amount: '25' }],
      [
        'prepare_funding',
        {
          kind: 'bridge-session',
          fromChain: '1',
          fromToken: '0xusdc',
          fromAmount: '1000000',
          fromAddress: '0xowner',
          toVenue: 'hyperliquid',
          paymentCurrency: 'eip155:1/erc20:0xusdc',
        },
      ],
      [
        'prepare_funding',
        { kind: 'bridge-payment', sessionId: 's-2', paymentTransactionHash: '0xtx' },
      ],
    ];
    for (const [name, args] of calls) {
      outputs.push(await runCall(rig, name, args));
    }
    const wire = rig.calls.map((c) => ({ method: c.method, url: c.url, body: c.body }));
    expect(sha256({ outputs, log, wire })).toBe(
      '1f2dd1d5725280f570a9ff91f89d791905e74b584f3e8de8646b60dd16d92252',
    );
  });

  it('pins paper-tools golden outputs, wire requests, and error hints', async () => {
    const order = { id: 'po-1', status: 'open', venue: 'polymarket', price: 0.42, size: 100 };
    const queue = [
      ok({ cash: 10000, reserved: 0, equity: 10000 }),
      ok({ cash: 500, reserved: 0, equity: 500 }),
      ok({ cash: 10000, reserved: 0, equity: 10000 }),
      ok(order),
      ok({ ...order, id: 'po-2', size: 12.123456, tif: 'IOC' }),
      ok([order], { meta: { total: 1, nextCursor: 'p-next' } }),
      ok({ ...order, fills: [] }),
      ok({ ...order, status: 'canceled' }),
      ok([], { meta: { total: 0, nextCursor: null } }),
      ok([]),
      ok({ asOf: '2026-10-01T00:00:00.000Z', positions: [] }),
      apiError(409, 'PAPER_NO_LIVE_BOOK', 'no live book'),
      apiError(500, 'UNKNOWN_CODE', 'raw upstream'),
    ];
    rig = await connect(queue, { enableTrade: false });
    const outputs: unknown[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [
      ['paper_account', {}],
      ['paper_reset_account', {}],
      ['paper_reset_account', { initialCash: 500, confirm: true }],
      ['paper_reset_account', { confirm: true }],
      [
        'paper_place_order',
        {
          venue: 'polymarket',
          marketId: 'mk-1',
          outcomeId: 'oc-1',
          side: 'buy',
          price: 0.42,
          size: 100,
          idempotencyKey: 'pk-1',
        },
      ],
      [
        'paper_place_order',
        {
          venue: 'kalshi',
          marketId: 'mk-2',
          outcomeId: 'oc-2',
          side: 'sell',
          price: 0.5,
          size: 12.123456,
          tif: 'IOC',
          expiresAt: '2099-12-31T00:00:00.000Z',
          clientOrderId: 'co-1',
          idempotencyKey: '  pk-2  ',
        },
      ],
      ['paper_list_orders', { status: 'open', venue: 'polymarket', cursor: 'c-1', limit: 25 }],
      ['paper_get_order', { orderId: 'po-1' }],
      ['paper_get_order', { orderId: ' po-1 ' }],
      ['paper_cancel_order', { orderId: 'po-1' }],
      ['paper_list_fills', { cursor: 'f-1', limit: 20 }],
      ['paper_positions', {}],
      ['paper_portfolio', {}],
      ['paper_account', {}],
      ['paper_account', {}],
    ];
    for (const [name, args] of calls) {
      outputs.push(await runCall(rig, name, args));
    }
    const wire = rig.calls.map((c) => ({
      method: c.method,
      url: c.url,
      body: c.body,
      idem: c.headers['idempotency-key'],
    }));
    expect(sha256({ outputs, wire })).toBe(
      'c7a27fc2b3d546e91b27fd20e073e4c1155a7a52d1236f4407f8c6c82ea26371',
    );
  });

  it('pins sports-tools golden outputs, wire requests, and hints', async () => {
    const meta = { asOf: '2026-09-20T12:00:00.000Z', degraded: false };
    const page = { limit: 5, hasMore: true, nextCursor: 's-next' };
    const queue = [
      ok({ sports: [{ sport: 'soccer' }] }, { meta }),
      ok([{ id: 'epl' }], { meta }),
      ok([{ id: 'ars' }], { meta }),
      ok({ generatedAt: '2026-11-06T00:00:00.000Z', sports: [] }),
      ok([{ fixtureId: 'fx-1' }], { meta, page, nextCursor: 's-next' }),
      ok([{ fixtureId: 'fx-1' }], { meta, page, nextCursor: 's-next' }),
      ok({ fixtureId: 'fx-1', markets: [{ marketType: 'total' }] }, { meta }),
      ok([{ marketType: 'total' }], { meta }),
      ok({ fixtureId: 'fx-1', series: [{ venue: 'kalshi', points: [] }] }, { meta }),
      apiError(404, 'ROUTE_NOT_FOUND', 'dark'),
      apiError(500, 'constructor', 'raw'),
    ];
    rig = await connect(queue, { enableTrade: false });
    const outputs: unknown[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [
      ['get_sports_facets', { kind: 'cascade', sport: 'soccer', competition: 'epl' }],
      ['get_sports_facets', { kind: 'competitions', sport: 'soccer' }],
      ['get_sports_facets', { kind: 'teams', sport: 'soccer', query: 'ars' }],
      ['get_sports_facets', { kind: 'cascade', competition: 'epl', query: 'ars' }],
      ['get_sports_launches', {}],
      [
        'get_sports_screen',
        {
          sport: 'soccer',
          status: 'live, scheduled',
          venues: 'polymarket, kalshi',
          avgVenues: 'kalshi, polymarket',
          avgWeights: 'polymarket:2, kalshi:0',
          limit: 5,
        },
      ],
      ['get_fixtures', { venue: 'kalshi', status: 'scheduled,final', limit: 10 }],
      ['get_fixture', { fixtureId: '  fx-1  ' }],
      [
        'compare_fixture_prices',
        { fixtureId: 'fx-1', venues: 'polymarket,kalshi', avgWeights: 'polymarket:3,kalshi:1' },
      ],
      ['get_fixture_price_history', { fixtureId: 'fx-1', venues: 'kalshi' }],
      ['get_fixture_price_history', { fixtureId: 'fx-1' }],
      ['get_sports_screen', {}],
    ];
    for (const [name, args] of calls) {
      outputs.push(await runCall(rig, name, args));
    }
    const wire = rig.calls.map((c) => ({ method: c.method, url: c.url }));
    expect(sha256({ outputs, wire })).toBe(
      '585e12f6e8ee6fdca8f6cbaef19aed09a5c4f0a874204465a046c509601a0b97',
    );
  });

  it('pins platform-tools golden outputs across trade doctor, usage, webhooks, and billing', async () => {
    const pureOutputs: unknown[] = [];
    pureOutputs.push(
      tradingEnvPresence({
        PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'secret-1',
        PREDICTEFY_VENUE_CRED_KALSHI_KEY_ID: '  ',
        PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN: 'tok-1',
        PREDICTEFY_EVM_PRIVATE_KEY: '0x1234',
        UNRELATED_VAR: 'ignored',
      }),
    );
    for (const c of DOCTOR_CASES) {
      pureOutputs.push(
        evaluateTradeDoctorRow(c.row, {
          scopes: c.scopes,
          env: { venueCredentialNames: c.names, evmPrivateKey: c.evmPrivateKey },
          isLocalSigningVenue,
        }),
      );
    }
    const fulfilled = (value: unknown): PromiseFulfilledResult<unknown> => ({
      status: 'fulfilled',
      value,
    });
    const rejected = (reason: unknown): PromiseRejectedResult => ({
      status: 'rejected',
      reason,
    });
    const doctorSetup = {
      env: {
        venueCredentialNames: [
          'PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY',
          'PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET',
          'PREDICTEFY_VENUE_CRED_POLYMARKET_API_PASSPHRASE',
          'PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN',
        ],
        evmPrivateKey: true,
      },
      isLocalSigningVenue,
    };
    const multiRows = [
      DOCTOR_CASES[0]!.row,
      {
        venue: 'predictfun',
        submit: false,
        gating: { armed: true, geoRestricted: false, artifactBounds: false },
        readiness: { buildable: true },
        requirements: {
          credentials: [
            { field: 'walletSigner', kind: 'wallet_signer' },
            { field: 'authToken', kind: 'session_token' },
          ],
          guideUrl: '/guides/trading/predict-fun',
        },
      },
      {
        venue: 'novig',
        submit: true,
        gating: { armed: true, geoRestricted: false, artifactBounds: true },
        readiness: { buildable: true },
        requirements: {
          credentials: [
            { field: 'clientId', kind: 'oauth_client_pair' },
            { field: 'accessToken', kind: 'access_token' },
          ],
        },
      },
      null,
    ];
    pureOutputs.push(
      tradeDoctorReport(
        fulfilled({ scopes: ['read', 'trade'] }),
        fulfilled(multiRows),
        doctorSetup,
      ),
      tradeDoctorReport(rejected({ status: 401 }), fulfilled([DOCTOR_CASES[0]!.row]), doctorSetup),
      tradeDoctorReport(fulfilled({ scopes: [, 'read'] }), fulfilled([, null]), doctorSetup),
    );

    const queue = [
      ok({ credits: 500, ledger: [] }),
      ok({ credits: 500, ledger: [] }),
      ok([{ id: 'wh-1' }]),
      ok([{ id: 'del-1' }]),
      ok({ id: 'wh-2', secret: 'whsec_1' }),
      ok({ id: 'wh-2', secret: 'whsec_2' }),
      ok({ deleted: true }),
      ok({ url: 'https://checkout.stripe.com/1' }),
      ok({ url: 'https://checkout.stripe.com/2' }),
      ok({ url: 'https://billing.stripe.com/3' }),
    ];
    rig = await connect(queue, { enableTrade: false });
    const toolOutputs: unknown[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [
      ['get_usage', {}],
      ['get_usage', { limit: 10, cursor: 'u-1' }],
      ['get_webhooks', { kind: 'endpoints' }],
      ['get_webhooks', { kind: 'deliveries', id: 'wh-1', after: 'del-0', limit: 10 }],
      [
        'manage_webhook',
        {
          action: 'create',
          url: 'https://example.com/hook?tok=sec#frag',
          events: 'ingest.run.completed',
        },
      ],
      [
        'manage_webhook',
        {
          action: 'create',
          url: 'https://example.com/hook?tok=sec#frag',
          events: 'ingest.run.completed',
          confirm: true,
        },
      ],
      ['manage_webhook', { action: 'rotate', id: 'wh-2' }],
      ['manage_webhook', { action: 'rotate', id: 'wh-2', confirm: true }],
      ['manage_webhook', { action: 'delete', id: 'wh-2' }],
      ['manage_webhook', { action: 'delete', id: 'wh-2', confirm: true }],
      ['create_billing_session', { kind: 'checkout', packId: 'pack-1' }],
      ['create_billing_session', { kind: 'subscribe', planId: 'plan-1' }],
      ['create_billing_session', { kind: 'portal' }],
    ];
    for (const [name, args] of calls) {
      toolOutputs.push(await runCall(rig, name, args));
    }
    const wire = rig.calls.map((c) => ({ method: c.method, url: c.url, body: c.body }));
    expect(sha256({ pureOutputs, toolOutputs, wire })).toBe(
      'ec2e275f585d1e1bbf99fd47158bc66bc86db38887c0cca7988709b984841bfd',
    );
  });
});

describe('deterministic hot-path work-reduction proofs (no wall-clock timers)', () => {
  it('data-tools: avoids re-splitting venues/incentives on budget refetch and skips unused rejectUnsupported work', async () => {
    const heavyRow = { marketId: 'mk-heavy', pad: 'x'.repeat(28_000) };
    rig = await connect(
      [
        ok([heavyRow, heavyRow], { page: { limit: 2, hasMore: true, nextCursor: 'c2' } }),
        ok([heavyRow], { page: { limit: 1, hasMore: true, nextCursor: 'c1' } }),
        ok([{ slug: 'politics' }]),
        ok([{ id: 'binance' }]),
      ],
      { enableTrade: false },
    );
    const splitSpy = jest.spyOn(String.prototype, 'split');
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = await callTool(rig.client, 'get_catalog_metadata', {
      kind: 'markets',
      venues: 'polymarket,kalshi',
      incentives: 'liquidity,volume',
      limit: 2,
    });
    expect(res.isError).toBe(false);
    expect(rig.calls).toHaveLength(2); // initial oversized page + 1 budget refetch
    const venuesSplits = splitSpy.mock.contexts.filter(
      (s) => typeof s === 'string' && s === 'polymarket,kalshi',
    ).length;
    const incentivesSplits = splitSpy.mock.contexts.filter(
      (s) => typeof s === 'string' && s === 'liquidity,volume',
    ).length;
    // Split ONCE before pagePayload, never repeated on refetch.
    expect(venuesSplits).toBe(1);
    expect(incentivesSplits).toBe(1);
    errSpy.mockRestore();
    splitSpy.mockRestore();

    // Valid get_catalog_metadata (categories) and get_feed_data (list) do not call rejectUnsupported.
    const includesSpy = jest.spyOn(Array.prototype, 'includes');
    const catRes = await callTool(rig.client, 'get_catalog_metadata', { kind: 'categories' });
    const feedRes = await callTool(rig.client, 'get_feed_data', { kind: 'list' });
    expect(catRes.isError).toBe(false);
    expect(feedRes.isError).toBe(false);
    const feedKindScans = includesSpy.mock.calls.filter(
      (call) => call[0] === 'list' || call[0] === 'ohlcv',
    ).length;
    expect(feedKindScans).toBe(0);
  });

  it('intel-tools: get_arbitrage parses Date.parse at most once per kept row and stops at walkLimit', async () => {
    const pageRows = Array.from({ length: 20 }, (_, i) => ({
      clusterId: `c-${i}`,
      asOf: `2026-10-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
    }));
    rig = await connect([ok(pageRows, { nextCursor: 'next-1' })], { enableTrade: false });
    const parseSpy = jest.spyOn(Date, 'parse');
    const res = await callTool(rig.client, 'get_arbitrage', { limit: 3 });
    expect(res.isError).toBe(false);
    // Old path parsed all 20 rows in page.filter + 3 kept rows again in oldestArbitrageAsOf = 23 calls.
    // Single-pass path stops at walkLimit=3 with exactly 3 Date.parse calls.
    expect(parseSpy).toHaveBeenCalledTimes(3);
  });

  it('intel-tools: get_matched_markets 2-venue echo check avoids Set rebuild and Array.prototype.some', async () => {
    rig = await connect(
      [
        ok([{ venueA: 'polymarket', venueB: 'kalshi' }], {
          meta: { pairVenues: ['kalshi', 'polymarket'] },
        }),
      ],
      { enableTrade: false },
    );
    const someSpy = jest.spyOn(Array.prototype, 'some');
    const res = await callTool(rig.client, 'get_matched_markets', {
      pairVenues: 'kalshi,polymarket',
    });
    expect(res.isError).toBe(false);
    // Neither echo validation nor row validation uses Array.prototype.some on the 2-venue fast path.
    const pairSomeCalls = someSpy.mock.contexts.filter((arr) => {
      if (!Array.isArray(arr) || arr.length === 0) return false;
      const first: unknown = arr[0];
      return (
        first === 'kalshi' ||
        (typeof first === 'object' &&
          first !== null &&
          Reflect.get(first, 'venueA') === 'polymarket')
      );
    }).length;
    expect(pairSomeCalls).toBe(0);
  });

  it('trade-tools: eliminates Object.fromEntries supplied() churn on exec_submit, exec_orders, and exec_refresh', async () => {
    const { client } = makeFakeExec();
    rig = await connect([], {
      enableTrade: true,
      execClient: client,
      venueCredentialEnv: { PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'cred-1' },
    });
    const fromEntriesSpy = jest.spyOn(Object, 'fromEntries');
    const trimSpy = jest.spyOn(String.prototype, 'trim');

    const submitRes = await callTool(rig.client, 'exec_submit', {
      venue: 'polymarket',
      idempotencyKey: 'idem-fast-1',
      executionId: 'ex-1',
      signature: '0xsig',
      owner: '0xowner',
      confirm: true,
    });
    const ordersRes = await callTool(rig.client, 'exec_orders', {
      venue: 'polymarket',
      kind: 'balance',
      owner: '0xowner',
      marketId: 'mk-1',
    });
    const refreshRes = await callTool(rig.client, 'exec_refresh', {
      venue: 'polymarket',
      executionId: 'ex-1',
      idempotencyKey: 'idem-fast-2',
      owner: '0xowner',
    });
    expect(submitRes.isError).toBe(false);
    expect(ordersRes.isError).toBe(false);
    expect(refreshRes.isError).toBe(false);

    // Zero supplied() calls built via Object.fromEntries on owner/signer/action/marketId fields
    // (only venueCredentials itself uses Object.fromEntries for env keys).
    const suppliedCalls = fromEntriesSpy.mock.calls.filter((call) => {
      const entries = call[0];
      if (!Array.isArray(entries)) return false;
      return entries.some(
        (pair) =>
          Array.isArray(pair) &&
          (pair[0] === 'owner' || pair[0] === 'marketId' || pair[0] === 'safeAddress'),
      );
    }).length;
    expect(suppliedCalls).toBe(0);

    // Printable ASCII idempotencyKey 'idem-fast-2' skips String.prototype.trim() completely.
    const idemTrims = trimSpy.mock.contexts.filter(
      (s) => typeof s === 'string' && s === 'idem-fast-2',
    ).length;
    expect(idemTrims).toBe(0);
  });

  it('paper-tools: integer order sizes skip size-grid regex and ASCII orderIds skip trim()', async () => {
    const order = { id: 'po-1', status: 'open', venue: 'polymarket', price: 0.5, size: 100 };
    const trimCountsBeforeSdk: number[] = [];
    const trimSpy = jest.spyOn(String.prototype, 'trim');
    const regexSpy = jest.spyOn(RegExp.prototype, 'test');
    rig = await connect([], {
      enableTrade: false,
      fetch: async (input) => {
        const url = String(input);
        trimCountsBeforeSdk.push(
          trimSpy.mock.contexts.filter(
            (s) => typeof s === 'string' && (s === 'po-1' || s === 'idem-paper-1'),
          ).length,
        );
        return url.includes('/orders/po-1') ? ok({ ...order, fills: [] }) : ok(order);
      },
    });

    const place = await callTool(rig.client, 'paper_place_order', {
      venue: 'polymarket',
      marketId: 'mk-1',
      outcomeId: 'oc-1',
      side: 'buy',
      price: 0.5,
      size: 100,
      idempotencyKey: 'idem-paper-1',
    });
    const gridTests = regexSpy.mock.calls.filter((call) => call[0] === '100').length;
    const get = await callTool(rig.client, 'paper_get_order', { orderId: 'po-1' });
    const totalTrims = trimSpy.mock.contexts.filter(
      (s) => typeof s === 'string' && (s === 'po-1' || s === 'idem-paper-1'),
    ).length;
    trimSpy.mockRestore();
    regexSpy.mockRestore();

    expect(place.isError).toBe(false);
    expect(get.isError).toBe(false);
    // Size-grid regex (/^-?\d+(?:\.\d{1,6})?$/) is skipped for safe integer size 100.
    expect(gridTests).toBe(0);
    // SDK itself trims idempotencyKey once (and orderId once in SDK path builder), while
    // paper-tools.ts skips trim() on clean ASCII inputs (never doubling the SDK trim count).
    expect(totalTrims).toBeLessThanOrEqual(3);
    expect(trimCountsBeforeSdk).toHaveLength(2);
  });

  it('sports-tools: get_sports_screen parses status/venues/avgVenues/avgWeights with zero split() and Object.fromEntries()', async () => {
    const meta = { asOf: '2026-09-20T12:00:00.000Z', degraded: false };
    const page = { limit: 5, hasMore: false, nextCursor: null };
    rig = await connect([ok([{ fixtureId: 'fx-1' }], { meta, page, nextCursor: null })], {
      enableTrade: false,
    });
    const splitSpy = jest.spyOn(String.prototype, 'split');
    const fromEntriesSpy = jest.spyOn(Object, 'fromEntries');

    const res = await callTool(rig.client, 'get_sports_screen', {
      status: 'live,scheduled',
      venues: 'polymarket,kalshi',
      avgVenues: 'kalshi,polymarket',
      avgWeights: 'polymarket:2,kalshi:1',
    });
    expect(res.isError).toBe(false);

    const csvSplits = splitSpy.mock.contexts.filter(
      (s) =>
        typeof s === 'string' &&
        (s === 'live,scheduled' ||
          s === 'polymarket,kalshi' ||
          s === 'kalshi,polymarket' ||
          s === 'polymarket:2,kalshi:1'),
    ).length;
    expect(csvSplits).toBe(0);
    expect(fromEntriesSpy).toHaveBeenCalledTimes(0);
  });

  it('platform-tools: tradeDoctorReport pre-indexes credentials once across many venues and tradingEnvPresence avoids Object.keys()', () => {
    const keysSpy = jest.spyOn(Object, 'keys');
    const env: NodeJS.ProcessEnv = {
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: 'k1',
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_SECRET: 's1',
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_PASSPHRASE: 'p1',
      PREDICTEFY_VENUE_CRED_KALSHI_KEY_ID: 'k2',
      PREDICTEFY_VENUE_CRED_KALSHI_PRIVATE_KEY: 'p2',
      PREDICTEFY_VENUE_CRED_PREDICTFUN_AUTH_TOKEN: 't1',
      PREDICTEFY_EVM_PRIVATE_KEY: '0x1234',
      PATH: '/usr/bin',
    };
    const presence = tradingEnvPresence(env);
    const keysCalls = keysSpy.mock.calls.length;
    keysSpy.mockRestore();
    expect(presence.venueCredentialNames).toHaveLength(6);
    expect(keysCalls).toBe(0);

    const rows = Array.from({ length: 16 }, (_, idx) => ({
      venue: idx === 0 ? 'polymarket' : `venue_${idx}`,
      submit: true,
      gating: { armed: true, geoRestricted: false, artifactBounds: true },
      readiness: { buildable: true },
      requirements: {
        credentials: [
          { field: 'apiKey', kind: 'api_key' },
          { field: 'apiSecret', kind: 'api_secret' },
          { field: 'apiPassphrase', kind: 'passphrase' },
        ],
      },
    }));
    const lowerSpy = jest.spyOn(String.prototype, 'toLowerCase');
    const arrayFromSpy = jest.spyOn(Array, 'from');
    const report = tradeDoctorReport(
      { status: 'fulfilled', value: { scopes: ['read', 'trade'] } },
      { status: 'fulfilled', value: rows },
      { env: presence, isLocalSigningVenue },
    );
    const arrayFromCalls = arrayFromSpy.mock.calls.length;
    const lowerCalls = lowerSpy.mock.calls.length;
    arrayFromSpy.mockRestore();
    lowerSpy.mockRestore();
    expect(report.venues).toHaveLength(16);
    expect(report.issues).toEqual([]);
    expect(arrayFromCalls).toBe(0);
    // 6 credential env names normalized ONCE upfront (6 toLowerCase calls total, not 16 * 6).
    expect(lowerCalls).toBe(6);
  });

  it('platform-tools: manage_webhook dry-run preview parses the target URL once instead of twice', async () => {
    rig = await connect([], { enableTrade: false });
    const OriginalURL = globalThis.URL;
    let webhookUrlParses = 0;
    const TrackedURL = class extends OriginalURL {
      constructor(input: string | URL, base?: string | URL) {
        if (String(input).includes('webhook-once.example.com')) {
          webhookUrlParses += 1;
        }
        super(input, base);
      }
    };
    globalThis.URL = TrackedURL;
    try {
      const res = await callTool(rig.client, 'manage_webhook', {
        action: 'create',
        url: 'https://webhook-once.example.com/hook?token=secret#frag',
        events: 'ingest.run.completed',
      });
      expect(res.isError).toBe(false);
      expect(webhookUrlParses).toBe(1);
    } finally {
      globalThis.URL = OriginalURL;
    }
  });
});

describe('boundary and fail-closed invariants across all 6 modules', () => {
  it('rejects Unicode whitespace and blank identifiers across paper, trade, sports, data, and platform tools', async () => {
    const { client } = makeFakeExec();
    rig = await connect([], { enableTrade: true, execClient: client });
    const unicodeSpaces = ['\u00A0', '\u2003', '\u3000', '\uFEFF', ' \u00A0 '];
    for (const blank of unicodeSpaces) {
      expect((await callTool(rig.client, 'paper_get_order', { orderId: blank })).isError).toBe(
        true,
      );
      expect(
        (await callTool(rig.client, 'paper_get_order', { orderId: `${blank}po-1` })).isError,
      ).toBe(true);
      expect(
        (
          await callTool(rig.client, 'exec_prepare', {
            venue: 'polymarket',
            idempotencyKey: blank,
            order: {},
          })
        ).isError,
      ).toBe(true);
      expect((await callTool(rig.client, 'get_fixture', { fixtureId: blank })).isError).toBe(true);
      expect(
        (await callTool(rig.client, 'get_sports_facets', { kind: 'cascade', competition: blank }))
          .isError,
      ).toBe(true);
      expect((await callTool(rig.client, 'run_sql', { query: blank })).isError).toBe(true);
      expect(
        (
          await callTool(rig.client, 'manage_webhook', {
            action: 'create',
            url: `${blank}https://example.com/hook`,
            events: 'ingest.run.completed',
          })
        ).isError,
      ).toBe(true);
    }
    expect(rig.calls).toHaveLength(0);
  });

  it('paper-tools: ignores Object.prototype error codes and rejects extreme/non-grid sizes', async () => {
    rig = await connect(
      [apiError(500, 'toString', 'upstream boom'), apiError(500, 'constructor', 'upstream boom 2')],
      { enableTrade: false },
    );
    for (const expected of ['upstream boom', 'upstream boom 2']) {
      const res = await callTool(rig.client, 'paper_account');
      expect(res.isError).toBe(true);
      expect(res.text).toContain(expected);
      expect(res.text).not.toContain('[native code]');
      expect(res.text).not.toContain('function ');
    }
    for (const badSize of [1e21, -1e21, 0.0000001, 1.1234567, 0, -5]) {
      const res = await callTool(rig.client, 'paper_place_order', {
        venue: 'polymarket',
        marketId: 'mk-1',
        outcomeId: 'oc-1',
        side: 'buy',
        price: 0.5,
        size: badSize,
        idempotencyKey: 'idem-bad-size',
      });
      expect(res.isError).toBe(true);
    }
    expect(rig.calls).toHaveLength(2);
  });

  it('intel-tools: drops Unicode-whitespace asOf rows and rejects sparse/non-string pairVenues echo', async () => {
    rig = await connect(
      [
        ok(
          [
            { clusterId: 'c-nbsp', asOf: '\u00A0\u2003' },
            { clusterId: 'c-invalid', asOf: 'invalid' },
            { clusterId: 'c-null', asOf: null },
            { clusterId: 'c-ok', asOf: '\u00A02026-10-05T00:00:00.000Z\u00A0' },
          ],
          { page: { hasMore: false } },
        ),
        ok([], { meta: { pairVenues: [null, 'kalshi'] } }),
        ok([], { meta: { pairVenues: ['kalshi', 'kalshi'] } }),
      ],
      { enableTrade: false },
    );
    const arb = await callTool(rig.client, 'get_arbitrage', { limit: 10 });
    expect(arb.isError).toBe(false);
    expect(arb.text).not.toContain('c-nbsp');
    expect(arb.text).not.toContain('c-invalid');
    expect(arb.text).toContain('c-null');
    expect(arb.text).toContain('c-ok');
    expect(arb.text).toContain('"asOf":"2026-10-05T00:00:00.000Z"');

    const badEcho1 = await callTool(rig.client, 'get_matched_markets', {
      pairVenues: 'kalshi,polymarket',
    });
    expect(badEcho1.isError).toBe(true);
    expect(badEcho1.text).toContain('server ignored or narrowed pairVenues');

    const badEcho2 = await callTool(rig.client, 'get_matched_markets', {
      pairVenues: 'kalshi,polymarket',
    });
    expect(badEcho2.isError).toBe(true);
    expect(badEcho2.text).toContain('server ignored or narrowed pairVenues');
  });

  it('trade-tools: preserves signed secret redaction on upstream failures and handles malformed exec list data', async () => {
    const rawHex = 'abcdef0123456789abcdef0123456789';
    const { client } = makeFakeExec();
    const brokenClient: ExecClient = {
      ...client,
      submit: async () => {
        throw new Error(`submit rejected for 0x${rawHex} and ${rawHex.toUpperCase()}`);
      },
      listOrders: async () => ({ data: 'not-an-array' }),
    };
    rig = await connect([], { enableTrade: true, execClient: brokenClient });
    const submitErr = await callTool(rig.client, 'exec_submit', {
      venue: 'polymarket',
      idempotencyKey: 'idem-redact-1',
      executionId: 'ex-1',
      signature: `0x${rawHex}`,
      confirm: true,
    });
    expect(submitErr.isError).toBe(true);
    expect(submitErr.text).not.toContain(rawHex);
    expect(submitErr.text).not.toContain(rawHex.toUpperCase());

    const listErr = await callTool(rig.client, 'exec_orders', {
      venue: 'polymarket',
      kind: 'list',
    });
    expect(listErr.isError).toBe(true);
    expect(listErr.text).toContain('EXEC_INVALID_RESPONSE');
  });

  it('sports-tools: rejects blank/malformed avgWeights, invalid status, and prototype venue in avgWeights', async () => {
    rig = await connect([], { enableTrade: false });
    for (const bad of [
      '',
      '   ',
      'polymarket:11',
      'polymarket:-1',
      'polymarket:2,',
      '__proto__:1',
    ]) {
      const res = await callTool(rig.client, 'get_sports_screen', { avgWeights: bad });
      expect(res.isError).toBe(true);
    }
    const badStatus = await callTool(rig.client, 'get_sports_screen', { status: 'live,bogus' });
    expect(badStatus.isError).toBe(true);
    expect(rig.calls).toHaveLength(0);
  });

  it('platform-tools: handles Unicode-whitespace env values, sparse arrays, and null/malformed doctor rows', () => {
    const presence = tradingEnvPresence({
      PREDICTEFY_VENUE_CRED_POLYMARKET_API_KEY: '\u00A0\u2003',
      PREDICTEFY_VENUE_CRED_KALSHI_API_KEY: 'valid-key',
      PREDICTEFY_EVM_PRIVATE_KEY: '\uFEFF',
    });
    expect(presence).toEqual({
      venueCredentialNames: ['PREDICTEFY_VENUE_CRED_KALSHI_API_KEY'],
      evmPrivateKey: false,
    });

    const sparseVenues = new Array<unknown>(3);
    sparseVenues[1] = DOCTOR_CASES[0]!.row;
    const report = tradeDoctorReport(
      { status: 'fulfilled', value: { scopes: ['read', 'trade'] } },
      { status: 'fulfilled', value: sparseVenues },
      { env: presence, isLocalSigningVenue },
    );
    expect(report.venues).toHaveLength(1);
    expect(report.issues).toContainEqual({ code: 'VENUE_ROW_INVALID' });

    expect(
      evaluateTradeDoctorRow(null, {
        scopes: ['trade'],
        env: presence,
        isLocalSigningVenue,
      }),
    ).toBeUndefined();
  });
});
