// has() — the ExchangeClient capability-map verb. Zero network (injected fetch):
// asserts the exact path/method and that the envelope's data is returned verbatim.
import { describe, it, expect } from '@jest/globals';
import { Predictefy, DEFAULT_BASE_URL } from '../src/index.js';
import type { ExchangeHas } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_has';

const REAL_CLOB: ExchangeHas = {
  volume24h: 'venue',
  fetchMarkets: true,
  fetchMarket: true,
  fetchMarketsPaginated: true,
  fetchCategories: true,
  fetchTags: true,
  fetchOrderBook: true,
  fetchOrderBooks: true,
  getExecutionPrice: true,
  getExecutionPriceDetailed: true,
  fetchTrades: true,
  fetchOHLCV: false,
  createOrder: false,
  cancelOrder: true,
  fetchOrder: false,
  fetchOpenOrders: false,
  fetchClosedOrders: false,
  fetchAllOrders: false,
  fetchMyTrades: false,
  fetchPositions: false,
  fetchBalance: false,
  buildOrder: true,
  submitOrder: true,
  watchOrderBook: false,
  watchOrderBooks: false,
  unwatchOrderBook: false,
  watchTrades: false,
  traderTrades: true,
  holders: true,
  leaderboard: true,
  walletProfile: true,
  smartMoney: true,
};

const SXBET: ExchangeHas = {
  ...REAL_CLOB,
  volume24h: 'derived_tape',
  fetchOHLCV: true,
  cancelOrder: false,
  buildOrder: false,
  submitOrder: false,
  holders: false,
  leaderboard: false,
  walletProfile: false,
};

describe('ExchangeClient.has()', () => {
  it('GETs /api/{exchange}/has and returns the capability map verbatim', async () => {
    const { fn, calls } = fakeFetch(ok(REAL_CLOB));
    const client = new Predictefy({ apiKey: KEY, fetch: fn });
    const has = await client.polymarket.has();

    const { origin, path } = parseUrl(calls[0]!.url);
    expect(calls[0]!.method).toBe('GET');
    expect(origin).toBe(DEFAULT_BASE_URL);
    expect(path).toBe('/api/polymarket/has');
    expect(has).toEqual(REAL_CLOB);
    expect(has.volume24h).toBe('venue');
  });

  it("passes through 'emulated' order-book capability for a synthetic-book venue", async () => {
    const { fn } = fakeFetch(
      ok({
        ...REAL_CLOB,
        fetchOrderBook: 'emulated',
        fetchTrades: false,
        watchTrades: 'emulated',
      }),
    );
    const client = new Predictefy({ apiKey: KEY, fetch: fn });
    const has = await client.rain.has();
    expect(has.fetchOrderBook).toBe('emulated');
    expect(has.fetchTrades).toBe(false);
    expect(has.watchTrades).toBe('emulated');
  });

  it('includes sxbet with catalog, real-book, tape, and stored-candle reads only', async () => {
    const { fn, calls } = fakeFetch(ok(SXBET));
    const client = new Predictefy({ apiKey: KEY, fetch: fn });
    const has = await client.sxbet.has();

    expect(parseUrl(calls[0]!.url).path).toBe('/api/sxbet/has');
    expect(has).toMatchObject({
      volume24h: 'derived_tape',
      fetchMarkets: true,
      fetchOrderBook: true,
      fetchTrades: true,
      fetchOHLCV: true,
      createOrder: false,
      cancelOrder: false,
      buildOrder: false,
      submitOrder: false,
    });
  });
});
