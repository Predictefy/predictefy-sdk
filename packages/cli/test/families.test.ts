// Round-trip coverage for every command family added by the REST-parity wave: the command
// parses, reaches the right SDK verb, and passes the flags it was given.
import { describe, expect, it } from '@jest/globals';
import { runCli } from '../src/index.js';
import { harness, mockSdk } from './helpers.js';

const KEY = { PREDICTEFY_API_KEY: 'pk_test' };

describe('catalog gaps', () => {
  it.each([
    [['markets', 'page', '--cursor', 'c1'], 'fetchMarketsPaginated'],
    [['markets', 'categories'], 'fetchCategories'],
    [['markets', 'tags', '--category', 'politics'], 'fetchTags'],
    [['markets', 'has', '--venue', 'kalshi'], 'has'],
    [['markets', 'orderbooks', 'a', 'b'], 'fetchOrderBooks'],
    [['events', 'get', 'e1'], 'fetchEvent'],
    [['events', 'page'], 'fetchEventsPaginated'],
    [['events', 'metadata', 'e1', '--venue', 'kalshi'], 'fetchEventMetadata'],
    [['events', 'series'], 'fetchSeries'],
  ])('routes %j to the SDK', async (args, method) => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(args, deps)).toBe(0);
    expect(exchange[method as keyof typeof exchange]).toHaveBeenCalled();
  });

  it('passes the batch order-book ids through verbatim', async () => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['markets', 'orderbooks', 'tok-1', 'tok-2'], deps)).toBe(0);
    expect(exchange.fetchOrderBooks).toHaveBeenCalledWith(['tok-1', 'tok-2']);
  });

  // Execution price walks a real book, so it must fetch one first and then price it.
  it('fetches the book before pricing, and honors --detailed', async () => {
    const { client, exchange } = mockSdk();
    const plain = harness(client, { env: KEY });
    expect(
      await runCli(
        ['markets', 'execution-price', 'tok-1', '--side', 'buy', '--size', '25'],
        plain.deps,
      ),
    ).toBe(0);
    expect(exchange.fetchOrderBook).toHaveBeenCalledWith({ outcomeId: 'tok-1' });
    expect(exchange.getExecutionPrice).toHaveBeenCalledWith({ bids: [], asks: [] }, 'buy', 25);
    expect(exchange.getExecutionPriceDetailed).not.toHaveBeenCalled();

    const detailed = harness(client, { env: KEY });
    expect(
      await runCli(
        ['markets', 'execution-price', 'tok-1', '--side', 'sell', '--size', '5', '--detailed'],
        detailed.deps,
      ),
    ).toBe(0);
    expect(exchange.getExecutionPriceDetailed).toHaveBeenCalledWith(
      { bids: [], asks: [] },
      'sell',
      5,
    );
  });

  it('parses the JSON filter arguments and rejects invalid JSON as usage', async () => {
    const { client, exchange } = mockSdk();
    const ok = harness(client, { env: KEY });
    expect(
      await runCli(
        ['markets', 'filter', '{"text":"fed"}', '--markets', '[{"marketId":"m1"}]'],
        ok.deps,
      ),
    ).toBe(0);
    expect(exchange.filterMarkets).toHaveBeenCalledWith([{ marketId: 'm1' }], { text: 'fed' });

    const bad = harness(client, { env: KEY });
    expect(await runCli(['events', 'filter', 'not-json', '--events', '[]'], bad.deps)).toBe(2);
    expect(bad.stderr.join('')).toContain('must be valid JSON');
  });
});

describe('cross-market intelligence', () => {
  // 2026-10-05: The matched-markets flag must reach the SDK without changing its CSV.
  it('passes --pair-venues through to fetchMatchedMarkets', async () => {
    const { client, exchange } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY });
    const code = await runCli(['matches', 'markets', '--pair-venues', 'kalshi,polymarket'], deps);
    expect(stderr.join('')).toBe('');
    expect(code).toBe(0);
    expect(exchange.fetchMatchedMarkets).toHaveBeenCalledWith({
      pairVenues: 'kalshi,polymarket',
    });
  });

  it('omits pairVenues from fetchMatchedMarkets when the flag is absent', async () => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['matches', 'markets'], deps)).toBe(0);
    expect(exchange.fetchMatchedMarkets).toHaveBeenCalledWith({});
  });

  // 2026-10-05: Match discovery also supports the both-leg filter in browse mode.
  it('passes --pair-venues through to fetchMarketMatches without an anchor', async () => {
    const { client, exchange } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY });
    const code = await runCli(['matches', 'list', '--pair-venues', 'kalshi,polymarket'], deps);
    expect(stderr.join('')).toBe('');
    expect(code).toBe(0);
    expect(exchange.fetchMarketMatches).toHaveBeenCalledWith({
      pairVenues: 'kalshi,polymarket',
    });
  });

  it('omits pairVenues from fetchMarketMatches when the flag is absent', async () => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['matches', 'list'], deps)).toBe(0);
    expect(exchange.fetchMarketMatches).toHaveBeenCalledWith({});
  });

  // 2026-10-05: The browse and price aliases need the same pair filter as their primary verbs.
  it.each([
    ['browse', 'fetchMatches'],
    ['prices', 'fetchMatchedPrices'],
  ])('passes --pair-venues from matches %s to %s', async (command, method) => {
    const { client, exchange } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY });
    const code = await runCli(['matches', command, '--pair-venues', 'kalshi,polymarket'], deps);
    expect(stderr.join('')).toBe('');
    expect(code).toBe(0);
    expect(exchange[method as keyof typeof exchange]).toHaveBeenCalledWith({
      pairVenues: 'kalshi,polymarket',
    });
  });

  it.each([
    ['browse', 'fetchMatches'],
    ['prices', 'fetchMatchedPrices'],
  ])('omits pairVenues from matches %s when absent', async (command, method) => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['matches', command], deps)).toBe(0);
    expect(exchange[method as keyof typeof exchange]).toHaveBeenCalledWith({});
  });

  it.each([
    [['matches', 'list', '--market-id', 'polymarket:m1'], 'fetchMarketMatches'],
    [['matches', 'browse'], 'fetchMatches'],
    [['matches', 'markets'], 'fetchMatchedMarkets'],
    [['matches', 'prices'], 'fetchMatchedPrices'],
    [['matches', 'compare', '--market-id', 'polymarket:m1'], 'compareMarketPrices'],
    [['matches', 'hedges', '--slug', 'a-slug'], 'fetchHedges'],
    [['matches', 'related', '--market-id', 'polymarket:m1'], 'fetchRelatedMarkets'],
    [['clusters', 'markets'], 'fetchMatchedMarketClusters'],
    [['clusters', 'events'], 'fetchMatchedEventClusters'],
  ])('routes %j to the router', async (args, method) => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(args, deps)).toBe(0);
    expect(exchange[method as keyof typeof exchange]).toHaveBeenCalled();
  });

  it('routes event matches and qualification to the top-level client', async () => {
    const { client, top } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['matches', 'events', '--event-id', 'kalshi:e1'], deps)).toBe(0);
    expect(top.fetchEventMatches).toHaveBeenCalledWith({ eventId: 'kalshi:e1' });

    expect(await runCli(['discrepancies', 'qualify', 'c1', '--size', '250'], deps)).toBe(0);
    expect(top.qualifyDiscrepancy).toHaveBeenCalledWith({ clusterId: 'c1', size: 250 });
  });

  it('requires an anchor for the lookup-only verbs', async () => {
    const { client } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['matches', 'compare'], deps)).toBe(2);
    expect(stderr.join('')).toContain('--market-id or --slug');
  });
});

describe('trader intelligence gaps', () => {
  it.each([
    [['traders', 'market-trades', 'm1', '--venue', 'polymarket'], 'fetchTraderTrades'],
    [['traders', 'holders', 'm1', '--venue', 'polymarket'], 'fetchHolders'],
    [['traders', 'wallet-trades', '0xabc', '--venue', 'polymarket'], 'fetchWalletTrades'],
  ])('routes %j to the venue', async (args, method) => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(args, deps)).toBe(0);
    expect(exchange[method as keyof typeof exchange]).toHaveBeenCalled();
  });

  it('forwards cursor pagination to the trader tape', async () => {
    const { client, exchange } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(
      await runCli(
        [
          'traders',
          'market-trades',
          'm1',
          '--venue',
          'polymarket',
          '--limit',
          '5',
          '--cursor',
          'c',
        ],
        deps,
      ),
    ).toBe(0);
    expect(exchange.fetchTraderTrades).toHaveBeenCalledWith('m1', { limit: 5, cursor: 'c' });
  });
});

describe('hosted accounts', () => {
  it.each([
    [['accounts', 'capabilities'], 'fetchCapabilities'],
    [['accounts', 'snapshot', 'owner'], 'fetchSnapshot'],
    [['accounts', 'balances', 'owner'], 'fetchBalances'],
    [['accounts', 'positions', 'owner'], 'fetchPositions'],
    [['accounts', 'open-orders', 'owner'], 'fetchOpenOrders'],
    [['accounts', 'fills', 'owner'], 'fetchFills'],
  ])('routes %j to the account client', async (args, method) => {
    const { client, account } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli([...args, '--venue', 'kalshi'], deps)).toBe(0);
    expect(account[method as keyof typeof account]).toHaveBeenCalled();
  });

  it('forwards the venue, account id, and cursor page', async () => {
    const { client, account } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(
      await runCli(
        ['accounts', 'fills', 'owner', '--venue', 'kalshi', '--limit', '10', '--cursor', 'c2'],
        deps,
      ),
    ).toBe(0);
    expect(account.fetchFills).toHaveBeenCalledWith({
      venue: 'kalshi',
      accountId: 'owner',
      limit: 10,
      cursor: 'c2',
    });
  });

  // 'router' is a catalog aggregate, never an account or execution route.
  it('refuses the router default as a venue', async () => {
    const { client, account } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['accounts', 'balances', 'owner'], deps)).toBe(2);
    expect(stderr.join('')).toContain('requires an explicit --venue');
    expect(account.fetchBalances).not.toHaveBeenCalled();
  });
});

describe('funding and bridge', () => {
  it.each([
    ['1.10', '1.10'],
    ['1234567890123.123456', '1234567890123.123456'],
    ['"25"', '25'],
    ['null', null],
  ])('sends the funding steps amount %s without rewriting it', async (typed, amount) => {
    const { client, funding } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    const args = ['funding', 'steps', '--venue', 'polymarket', '--field', `amount=${typed}`];
    expect(
      await runCli([...args, '--field', 'exchange=ctf', '--field', 'sourceAsset=pusd'], deps),
    ).toBe(0);
    expect(funding.buildFundingSteps).toHaveBeenCalledWith({
      venue: 'polymarket',
      amount,
      exchange: 'ctf',
      sourceAsset: 'pusd',
    });
  });

  it('routes the three funding verbs', async () => {
    const { client, funding } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(['funding', 'requirements', '--venue', 'polymarket'], deps)).toBe(0);
    expect(funding.getRequirements).toHaveBeenCalledWith({ venue: 'polymarket' });

    expect(
      await runCli(
        ['funding', 'steps', '--venue', 'polymarket', '--owner', '0xabc', '--field', 'amount=25'],
        deps,
      ),
    ).toBe(0);
    expect(funding.buildFundingSteps).toHaveBeenCalledWith({
      venue: 'polymarket',
      owner: '0xabc',
      // The Polymarket steps route refuses a JSON number, so the amount stays the typed text.
      amount: '25',
    });

    expect(
      await runCli(
        [
          'funding',
          'transfer-plan',
          '--from-venue',
          'hyperliquid',
          '--to-venue',
          'polymarket',
          '--amount',
          '100',
          '--owner',
          '0xabc',
        ],
        deps,
      ),
    ).toBe(0);
    expect(funding.getTransferPlan).toHaveBeenCalledWith({
      fromVenue: 'hyperliquid',
      toVenue: 'polymarket',
      amount: '100',
      owner: '0xabc',
    });
  });

  it('routes the five bridge verbs', async () => {
    const { client, funding } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    const quoteArgs = [
      '--from-chain',
      '137',
      '--from-token',
      'USDC',
      '--from-amount',
      '1000000',
      '--from-address',
      '0xabc',
    ];

    expect(await runCli(['bridge', 'quote', ...quoteArgs, '--to-venue', 'hyperliquid'], deps)).toBe(
      0,
    );
    expect(funding.getBridgeQuote).toHaveBeenCalledWith({
      fromChain: '137',
      fromToken: 'USDC',
      fromAmount: '1000000',
      fromAddress: '0xabc',
      toVenue: 'hyperliquid',
    });

    expect(await runCli(['bridge', 'status', '--tx-hash', '0xdeadbeef'], deps)).toBe(0);
    expect(funding.getBridgeStatus).toHaveBeenCalledWith({ txHash: '0xdeadbeef' });

    expect(
      await runCli(
        [
          'bridge',
          'session',
          'create',
          ...quoteArgs,
          '--to-venue',
          'hyperliquid',
          '--payment-currency',
          'eip155:137/erc20:0x1',
        ],
        deps,
      ),
    ).toBe(0);
    expect(funding.createBridgeSession).toHaveBeenCalledWith({
      fromChain: '137',
      fromToken: 'USDC',
      fromAmount: '1000000',
      fromAddress: '0xabc',
      toVenue: 'hyperliquid',
      paymentCurrency: 'eip155:137/erc20:0x1',
    });

    expect(await runCli(['bridge', 'session', 'get', 'bs-1'], deps)).toBe(0);
    expect(funding.getBridgeSession).toHaveBeenCalledWith('bs-1');

    expect(
      await runCli(['bridge', 'session', 'payment', 'bs-1', '--tx-hash', '0xfeed'], deps),
    ).toBe(0);
    expect(funding.updateBridgeSessionPayment).toHaveBeenCalledWith('bs-1', {
      paymentTransactionHash: '0xfeed',
    });
  });
});

describe('billing', () => {
  it('prints the Stripe URL instead of collecting payment data', async () => {
    const { client, billing } = mockSdk();
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['billing', 'checkout', '--pack', 'pack_10'], deps)).toBe(0);
    expect(billing.checkout).toHaveBeenCalledWith({ packId: 'pack_10' });
    expect(stdout.join('')).toContain('https://checkout.stripe.com/pay/cs_test');

    expect(await runCli(['billing', 'subscribe', '--plan', 'pro'], deps)).toBe(0);
    expect(billing.subscribe).toHaveBeenCalledWith({ planId: 'pro' });

    expect(await runCli(['billing', 'portal'], deps)).toBe(0);
    expect(billing.createBillingPortalSession).toHaveBeenCalled();
  });
});

describe('data feeds', () => {
  it.each([
    [['feeds', 'list'], 'list'],
    [['feeds', 'markets', 'binance'], 'loadMarkets'],
    [['feeds', 'ticker', 'binance', 'BTC/USDT'], 'fetchTicker'],
    [['feeds', 'tickers', 'binance', '--symbols', 'BTC/USDT,ETH/USDT'], 'fetchTickers'],
    [['feeds', 'candles', 'binance', 'BTC/USDT', '--timeframe', '1h'], 'fetchOHLCV'],
    [['feeds', 'oracle-round', 'chainlink', 'BTC/USD'], 'fetchOracleRound'],
    [['feeds', 'oracle-history', 'chainlink', 'BTC/USD', '--limit', '5'], 'fetchOracleHistory'],
    [['feeds', 'history', 'binance', 'BTC/USDT', '--max-size', '10'], 'fetchHistoricalPrices'],
  ])('routes %j to the feeds client', async (args, method) => {
    const { client, feeds } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(await runCli(args, deps)).toBe(0);
    expect(feeds[method as keyof typeof feeds]).toHaveBeenCalled();
  });

  it('routes feed orderbook without reporting missing depth as success', async () => {
    const { client, feeds } = mockSdk();
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['feeds', 'orderbook', 'binance'], deps)).toBe(1);
    expect(feeds.feedFetchOrderBook).toHaveBeenCalledWith({ feed: 'binance' });
    expect(stdout).toEqual([]);
  });

  it('splits the symbols list and forwards feed bounds', async () => {
    const { client, feeds } = mockSdk();
    const { deps } = harness(client, { env: KEY });
    expect(
      await runCli(['feeds', 'tickers', 'binance', '--symbols', 'BTC/USDT,ETH/USDT'], deps),
    ).toBe(0);
    expect(feeds.fetchTickers).toHaveBeenCalledWith({
      feed: 'binance',
      symbols: ['BTC/USDT', 'ETH/USDT'],
    });

    expect(
      await runCli(
        ['feeds', 'history', 'binance', 'BTC/USDT', '--from', '100', '--order', 'asc'],
        deps,
      ),
    ).toBe(0);
    expect(feeds.fetchHistoricalPrices).toHaveBeenCalledWith({
      feed: 'binance',
      symbol: 'BTC/USDT',
      fromTimestamp: 100,
      order: 'asc',
    });
  });
});

describe('sql and mappings', () => {
  it('sends one read-only statement and tabulates the server field order', async () => {
    const { client, top } = mockSdk();
    top.executeSql.mockImplementationOnce(async () => ({
      rows: [{ venue: 'kalshi', n: 2 }],
      fields: [{ name: 'venue' }, { name: 'n' }],
      rowCount: 1,
      truncated: false,
    }));
    const { deps, stdout } = harness(client, { env: KEY });
    expect(await runCli(['sql', 'select 1'], deps)).toBe(0);
    expect(top.executeSql).toHaveBeenCalledWith({ query: 'select 1' });
    expect(stdout.join('')).toContain('venue');
    expect(stdout.join('')).toContain('kalshi');
  });

  it('parses venue:marketId pairs and rejects a malformed one', async () => {
    const { client, top } = mockSdk();
    const ok = harness(client, { env: KEY });
    expect(await runCli(['mappings', 'kalshi:m1', 'polymarket:0xabc'], ok.deps)).toBe(0);
    expect(top.fetchMappings).toHaveBeenCalledWith([
      { venue: 'kalshi', marketId: 'm1' },
      { venue: 'polymarket', marketId: '0xabc' },
    ]);

    const bad = harness(client, { env: KEY });
    expect(await runCli(['mappings', 'kalshi'], bad.deps)).toBe(2);
    expect(bad.stderr.join('')).toContain('venue:marketId');
  });
});

// Reads sign nothing, so they take exactly ONE gate: the execution origin. `trade status`
// follows the same rule, so no read is gated more tightly than its neighbour.
const SERVICE_ENV = { ...KEY, PREDICTEFY_EXEC_BASE_URL: 'https://exec.example.com' };

describe('execution lifecycle reads', () => {
  it('refuses every exec read without the execution origin, and never calls the service', async () => {
    const { client, exec } = mockSdk();
    const { deps, stderr } = harness(client, { env: KEY });
    expect(await runCli(['exec', 'venues'], deps)).toBe(1);
    expect(stderr.join('')).toContain('PREDICTEFY_EXEC_BASE_URL');
    expect(exec.execListVenues).not.toHaveBeenCalled();
  });

  it('lists armed venues as a path table', async () => {
    const { client, exec } = mockSdk();
    const { deps, stdout } = harness(client, { env: SERVICE_ENV });
    expect(await runCli(['exec', 'venues'], deps)).toBe(0);
    expect(exec.execListVenues).toHaveBeenCalled();
    expect(stdout.join('')).toContain('hyperliquid');
    expect(stdout.join('')).toContain('build');
  });

  it('selects the order list by --status', async () => {
    const { client, exec } = mockSdk();
    const { deps } = harness(client, { env: SERVICE_ENV });
    const venue = ['--venue', 'hyperliquid'];
    expect(await runCli(['exec', 'orders', ...venue], deps)).toBe(0);
    expect(exec.fetchOpenOrders).toHaveBeenCalledWith({ venue: 'hyperliquid' });

    expect(await runCli(['exec', 'orders', ...venue, '--status', 'closed'], deps)).toBe(0);
    expect(exec.fetchClosedOrders).toHaveBeenCalled();

    expect(await runCli(['exec', 'orders', ...venue, '--status', 'all'], deps)).toBe(0);
    expect(exec.fetchAllOrders).toHaveBeenCalled();
  });

  it.each([
    [['exec', 'trades'], 'fetchMyTrades'],
    [['exec', 'positions'], 'fetchPositions'],
    [['exec', 'balance'], 'fetchBalance'],
  ])('routes %j to the exec client', async (args, method) => {
    const { client, exec } = mockSdk();
    const { deps } = harness(client, { env: SERVICE_ENV });
    expect(await runCli([...args, '--venue', 'hyperliquid'], deps)).toBe(0);
    expect(exec[method as keyof typeof exec]).toHaveBeenCalledWith({ venue: 'hyperliquid' });
  });
});
