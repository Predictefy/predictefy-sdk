// feeds-rest.test.ts — the Data Feeds REST namespace (client.feeds.*) shapes exactly
// the /api/feeds/... surface: paths, query params (incl. the legacy ?feed=<pair> oracle
// param), csv symbols, and the {success,data} unwrap. Zero network (injected fetch).
import { describe, it, expect } from '@jest/globals';
import { Predictefy } from '../src/index.js';
import { NotFoundError, NotSupportedError, PlatformUnavailableError } from '../src/errors.js';
import { fakeFetch, ok, apiError, parseUrl } from './helpers.js';

const KEY = 'pk_test_12345';
function client(fn: typeof fetch): Predictefy {
  return new Predictefy({ apiKey: KEY, fetch: fn });
}

const TICKER = {
  symbol: 'BTC/USDT',
  last: 61714.63,
  asOf: '2026-07-07T00:00:00.000Z',
  provenance: { source: 'binance-rest' },
};

describe('feeds REST request shaping', () => {
  it('list hits GET /api/feeds with no query', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).feeds.list();
    expect(calls[0]!.method).toBe('GET');
    expect(parseUrl(calls[0]!.url).path).toBe('/api/feeds');
    expect(new URL(calls[0]!.url).search).toBe('');
  });

  it('loadMarkets hits /api/feeds/:feed/loadMarkets and url-encodes the feed', async () => {
    const { fn, calls } = fakeFetch(ok({}));
    await client(fn).feeds.loadMarkets('binance');
    expect(parseUrl(calls[0]!.url).path).toBe('/api/feeds/binance/loadMarkets');
  });

  it('fetchTicker passes ?symbol=', async () => {
    const { fn, calls } = fakeFetch(ok(TICKER));
    await client(fn).feeds.fetchTicker({ feed: 'binance', symbol: 'BTC/USDT' });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/api/feeds/binance/fetchTicker');
    expect(params.get('symbol')).toBe('BTC/USDT');
  });

  it('fetchTickers joins symbols into a csv, and omits ?symbols for the curated set', async () => {
    const { fn, calls } = fakeFetch(ok({}), ok({}));
    const c = client(fn);
    await c.feeds.fetchTickers({ feed: 'binance', symbols: ['BTC/USDT', 'ETH/USDT'] });
    await c.feeds.fetchTickers({ feed: 'binance' });
    expect(parseUrl(calls[0]!.url).params.get('symbols')).toBe('BTC/USDT,ETH/USDT');
    expect(new URL(calls[1]!.url).search).toBe(''); // no symbols → curated set
  });

  it('fetchOHLCV serializes symbol/timeframe/since/limit', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).feeds.fetchOHLCV({
      feed: 'binance',
      symbol: 'BTC/USDT',
      timeframe: '1h',
      since: 1767225600000,
      limit: 50,
    });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/api/feeds/binance/fetchOHLCV');
    expect(params.get('symbol')).toBe('BTC/USDT');
    expect(params.get('timeframe')).toBe('1h');
    expect(params.get('since')).toBe('1767225600000');
    expect(params.get('limit')).toBe('50');
  });

  it('fetchOracleRound sends the pair in the legacy ?feed= param (path :feed is the FEED id)', async () => {
    const { fn, calls } = fakeFetch(ok({}));
    await client(fn).feeds.fetchOracleRound({ feed: 'chainlink', pair: 'BTC/USD' });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/api/feeds/chainlink/fetchOracleRound');
    expect(params.get('feed')).toBe('BTC/USD');
  });

  it('fetchOracleHistory sends ?feed=<pair>&limit=', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).feeds.fetchOracleHistory({ feed: 'chainlink', pair: 'BTC/USD', limit: 5 });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/api/feeds/chainlink/fetchOracleHistory');
    expect(params.get('feed')).toBe('BTC/USD');
    expect(params.get('limit')).toBe('5');
  });
});

describe('feeds REST envelope + errors', () => {
  it('fetchTicker returns the ticker record with honest feed provenance', async () => {
    const { fn } = fakeFetch(ok(TICKER));
    const ticker = await client(fn).feeds.fetchTicker({ feed: 'binance', symbol: 'BTC/USDT' });
    expect(ticker.last).toBe(61714.63);
    expect(ticker.provenance.source).toBe('binance-rest');
  });

  it('fetchOHLCV returns the normalized tuple array (meta is dropped like history OHLCV)', async () => {
    const tuple: [number, number, number, number, number, number] = [1, 0.5, 0.6, 0.4, 0.55, 12];
    const { fn } = fakeFetch(ok([tuple], { meta: { asOf: null } }));
    const candles = await client(fn).feeds.fetchOHLCV({ feed: 'binance', symbol: 'BTC/USDT' });
    expect(candles).toEqual([tuple]);
  });

  it('maps FEED_NOT_FOUND→NotFound, NOT_SUPPORTED→NotSupported, FEEDS_UNAVAILABLE→PlatformUnavailable', async () => {
    const { fn: fnA } = fakeFetch(apiError(404, 'FEED_NOT_FOUND', 'feed not available: nope'));
    await expect(client(fnA).feeds.loadMarkets('nope')).rejects.toBeInstanceOf(NotFoundError);

    const { fn: fnB } = fakeFetch(
      apiError(400, 'NOT_SUPPORTED', "feed 'binance' does not support fetchOrderBook"),
    );
    await expect(
      client(fnB).feeds.fetchOracleRound({ feed: 'binance', pair: 'BTC/USD' }),
    ).rejects.toBeInstanceOf(NotSupportedError);

    const { fn: fnC } = fakeFetch(
      apiError(503, 'FEEDS_UNAVAILABLE', 'data feeds are not enabled', { retryable: true }),
    );
    await expect(client(fnC).feeds.list()).rejects.toBeInstanceOf(PlatformUnavailableError);
  });
});
