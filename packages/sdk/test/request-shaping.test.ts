// request-shaping.test.ts — the SDK builds exactly the openapi.yaml surface:
// paths, query params, POST bodies, and auth headers. Zero network (injected fetch).
import { describe, it, expect, afterEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { Predictefy, DEFAULT_BASE_URL } from '../src/index.js';
import { HttpClient } from '../src/http.js';
import { SDK_VERSION } from '../src/version.js';
import type { FetchEventsParams, FetchMarketsParams } from '../src/types.js';
import { fakeFetch, ok, parseUrl } from './helpers.js';

const KEY = 'pk_test_12345';

function client(fn: typeof fetch, extra: Record<string, unknown> = {}): Predictefy {
  return new Predictefy({ apiKey: KEY, fetch: fn, ...extra });
}

afterEach(() => {
  delete process.env.PREDICTEFY_API_KEY;
});

describe('auth + base URL', () => {
  it('sends Authorization: Bearer and hits the default production base URL', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).polymarket.fetchMarkets();
    const call = calls[0]!;
    expect(call.url.startsWith(`${DEFAULT_BASE_URL}/api/polymarket/fetchMarkets`)).toBe(true);
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers.accept).toBe('application/json');
  });

  it('falls back to the PREDICTEFY_API_KEY environment variable', async () => {
    process.env.PREDICTEFY_API_KEY = 'pk_env_67890';
    const { fn, calls } = fakeFetch(ok([]));
    await new Predictefy({ fetch: fn }).kalshi.fetchMarkets();
    expect(calls[0]!.headers.authorization).toBe('Bearer pk_env_67890');
  });

  it('prefers the explicit apiKey over the environment', async () => {
    process.env.PREDICTEFY_API_KEY = 'pk_env_67890';
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).kalshi.fetchMarkets();
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('omits the Authorization header when no key is configured', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await new Predictefy({ fetch: fn }).polymarket.fetchMarkets();
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it('honors a custom baseUrl and trims trailing slashes', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn, { baseUrl: 'http://localhost:3000/' }).polymarket.fetchMarkets();
    expect(calls[0]!.url.startsWith('http://localhost:3000/api/polymarket/fetchMarkets')).toBe(
      true,
    );
  });
});

// The ops dashboard counts adoption by client from the START of this header, and the server's
// parser accepts exactly `predictefy-(sdk|mcp|cli|python)/<version>`. The SDK states its version
// as a literal (src/version.ts) so bundled and edge builds never read package.json at import;
// the expected version here IS read from package.json, at test time, so a bump that forgets
// version.ts fails below.
describe('User-Agent', () => {
  const { version } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };

  it('keeps the committed SDK_VERSION equal to package.json, so a bump cannot forget it', () => {
    expect(SDK_VERSION).toBe(version);
  });

  it('identifies as predictefy-sdk/<package version> by default', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).polymarket.fetchMarkets();
    expect(calls[0]!.headers['user-agent']).toBe(`predictefy-sdk/${version}`);
  });

  it('sends the userAgent option instead, on the exec origin too', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const sdk = client(fn, { userAgent: 'predictefy-cli/9.9.9', execBaseUrl: 'http://exec.test' });
    await sdk.polymarket.fetchMarkets();
    await sdk.exec.execListVenues();
    expect(calls.map((call) => call.headers['user-agent'])).toEqual([
      'predictefy-cli/9.9.9',
      'predictefy-cli/9.9.9',
    ]);
  });

  it('labels history replay pages too, through the same default and option', async () => {
    // Replay answers NDJSON, so it builds its own request beside HttpClient. It must still
    // carry the shared default and the option, never the runtime's own User-Agent.
    const emptyPage = (): Response =>
      new Response('{"k":"cursor","next":null,"rows":0}\n', {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      });
    const { fn, calls } = fakeFetch(emptyPage(), emptyPage());
    const params = {
      venue: 'kalshi',
      outcomeId: 'o1',
      kind: 'tob' as const,
      since: '2026-01-01T00:00:00.000Z',
      until: '2026-01-02T00:00:00.000Z',
    };
    await client(fn).historyReplay(params);
    await client(fn, { userAgent: 'predictefy-cli/9.9.9' }).historyReplay(params);
    expect(calls.map((call) => call.headers['user-agent'])).toEqual([
      `predictefy-sdk/${version}`,
      'predictefy-cli/9.9.9',
    ]);
  });

  it('lets a caller-supplied User-Agent win in any case, never sending two', async () => {
    // A plain object keeps 'User-Agent' and 'user-agent' as two keys, and fetch would join
    // them into one comma-separated value the server's parser cannot read.
    const { fn, calls } = fakeFetch(ok([]));
    await new HttpClient({ baseUrl: 'http://api.test', fetchFn: fn }).request('GET', '/x', {
      headers: { 'User-Agent': 'caller/1.0' },
    });
    expect(calls[0]!.headers).toEqual({ accept: 'application/json', 'User-Agent': 'caller/1.0' });
  });
});

describe('markets/events/series verbs', () => {
  // 2026-10-05: Close bounds must survive both listing verbs and their aliases.
  it.each<
    [
      string,
      string | number | Date | undefined,
      string | number | Date | undefined,
      string | undefined,
      string | undefined,
    ]
  >([
    ['after only', '2026-10-05T01:00:00+01:00', undefined, '2026-10-05T01:00:00+01:00', undefined],
    ['before only', undefined, '2026-10-06T00:00:00Z', undefined, '2026-10-06T00:00:00Z'],
    [
      'ISO strings',
      '2026-10-05T00:00:00Z',
      '2026-10-06T00:00:00Z',
      '2026-10-05T00:00:00Z',
      '2026-10-06T00:00:00Z',
    ],
    // 2026-10-05: not closeAfter=0: the server answers 400 to it, so the SDK refuses any 200 page.
    ['epoch milliseconds', 1600000000000, 1700000000123, '1600000000000', '1700000000123'],
    [
      'Dates',
      new Date('2026-10-05T01:00:00+01:00'),
      new Date('2026-10-06T00:00:00Z'),
      '2026-10-05T00:00:00.000Z',
      '2026-10-06T00:00:00.000Z',
    ],
    ['omitted bounds', undefined, undefined, undefined, undefined],
  ])('forwards close-date filters: %s', async (_name, closeAfter, closeBefore, after, before) => {
    // 2026-10-10: Bounded success fixtures echo the canonical instants applied.
    const echoes: Record<string, Record<string, string>> = {
      'after only': { closeAfter: '2026-10-05T00:00:00.000Z' },
      'before only': { closeBefore: '2026-10-06T00:00:00.000Z' },
      'ISO strings': {
        closeAfter: '2026-10-05T00:00:00.000Z',
        closeBefore: '2026-10-06T00:00:00.000Z',
      },
      'epoch milliseconds': {
        closeAfter: '2020-09-13T12:26:40.000Z',
        closeBefore: '2023-11-14T22:13:20.123Z',
      },
      Dates: { closeAfter: '2026-10-05T00:00:00.000Z', closeBefore: '2026-10-06T00:00:00.000Z' },
    };
    const meta = echoes[_name];
    const extra = meta === undefined ? {} : { meta };
    const { fn, calls } = fakeFetch(ok([], extra), ok([], extra), ok([], extra), ok([], extra));
    const sdk = client(fn);
    const marketParams: FetchMarketsParams = { closeAfter, closeBefore };
    const eventParams: FetchEventsParams = { closeAfter, closeBefore };
    await sdk.polymarket.fetchMarkets(marketParams);
    await sdk.polymarket.fetchMarketsPaginated(marketParams);
    await sdk.router.fetchEvents(eventParams);
    await sdk.router.fetchEventsPaginated(eventParams);

    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/api/polymarket/fetchMarkets',
      '/api/polymarket/fetchMarkets',
      '/api/router/fetchEvents',
      '/api/router/fetchEvents',
    ]);
    const expected = {
      ...(after === undefined ? {} : { closeAfter: after }),
      ...(before === undefined ? {} : { closeBefore: before }),
    };
    for (const call of calls) {
      expect(call.method).toBe('GET');
      expect(Object.fromEntries(parseUrl(call.url).params)).toEqual(expected);
    }
  });

  // 2026-10-19 (terminal catalog): The market-only read controls reach both listing aliases.
  it('forwards undated, ids, updatedAfter and sort=updatedAt on both market aliases', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const sdk = client(fn);
    const params: FetchMarketsParams = {
      undated: 'include',
      ids: ['polymarket:2744695', 'kalshi:KXPAYROLLS'],
      updatedAfter: '2026-10-19T00:00:00.000Z',
      sort: 'updatedAt',
    };
    await sdk.polymarket.fetchMarkets(params);
    await sdk.polymarket.fetchMarketsPaginated(params);

    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/api/polymarket/fetchMarkets',
      '/api/polymarket/fetchMarkets',
    ]);
    const expected = {
      undated: 'include',
      // Form style, not exploded: one comma-separated value in the requested order.
      ids: 'polymarket:2744695,kalshi:KXPAYROLLS',
      updatedAfter: '2026-10-19T00:00:00.000Z',
      sort: 'updatedAt',
    };
    for (const call of calls) {
      expect(Object.fromEntries(parseUrl(call.url).params)).toEqual(expected);
    }
  });

  it('fetchMarkets serializes list + cursor params and skips undefined', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).polymarket.fetchMarkets({
      limit: 5,
      status: 'all',
      sort: 'liquidity',
      query: 'fed',
      searchIn: 'title',
      searchMode: 'hybrid',
      cursor: 'c-1',
      snapshotTTL: 0,
      category: undefined,
    });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/api/polymarket/fetchMarkets');
    expect(params.get('limit')).toBe('5');
    expect(params.get('status')).toBe('all');
    expect(params.get('sort')).toBe('liquidity');
    expect(params.get('query')).toBe('fed');
    expect(params.get('searchIn')).toBe('title');
    expect(params.get('searchMode')).toBe('hybrid');
    expect(params.get('cursor')).toBe('c-1');
    expect(params.get('snapshotTTL')).toBe('0');
    expect(params.has('category')).toBe(false);
  });

  it('serializes canonical taxonomy arrays as comma-separated market and event params', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const c = client(fn);
    await c.polymarket.fetchMarkets({
      categories: ['politics', 'crypto'],
      excludeCategories: ['mentions'],
      tags: ['nfl'],
      excludeTags: ['trump', 'bitcoin'],
    });
    await c.router.fetchEvents({
      categories: ['sports', 'culture'],
      excludeCategories: ['other'],
      tags: ['nba', 'nfl'],
      excludeTags: ['ai'],
    });

    expect(Object.fromEntries(parseUrl(calls[0]!.url).params)).toEqual({
      categories: 'politics,crypto',
      excludeCategories: 'mentions',
      tags: 'nfl',
      excludeTags: 'trump,bitcoin',
    });
    expect(Object.fromEntries(parseUrl(calls[1]!.url).params)).toEqual({
      categories: 'sports,culture',
      excludeCategories: 'other',
      tags: 'nba,nfl',
      excludeTags: 'ai',
    });
  });

  it('fetchMarkets with no params sends no query string', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).polymarket.fetchMarkets();
    expect(calls[0]!.url).toBe(`${DEFAULT_BASE_URL}/api/polymarket/fetchMarkets`);
  });

  // 2026-10-06 (review round 10): an explicit null params object (outside the types, but what
  // main accepted) still sends an empty query and returns the page; the close-bound freeze
  // reads its spread copy, never the caller's object.
  it.each<['fetchMarkets' | 'fetchEvents']>([['fetchMarkets'], ['fetchEvents']])(
    '%s with null params sends no query string and returns the page',
    async (method) => {
      const { fn, calls } = fakeFetch(ok([]));
      const page = await client(fn).polymarket[method](null as never);
      expect([...page]).toEqual([]);
      expect(calls[0]!.url).toBe(`${DEFAULT_BASE_URL}/api/polymarket/${method}`);
    },
  );

  it('client.exchange(name) and client.router hit the right path segment', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok([]));
    const c = client(fn);
    await c.exchange('kalshi').fetchMarkets();
    await c.router.fetchMarkets({ query: 'btc' });
    expect(parseUrl(calls[0]!.url).path).toBe('/api/kalshi/fetchMarkets');
    expect(parseUrl(calls[1]!.url).path).toBe('/api/router/fetchMarkets');
    expect(parseUrl(calls[1]!.url).params.get('query')).toBe('btc');
  });

  it('fetchMarket accepts a marketId string shorthand or a {slug} object', async () => {
    const market = { marketId: 'm1' };
    const { fn, calls } = fakeFetch(ok(market), ok(market));
    const c = client(fn);
    await c.polymarket.fetchMarket('mkt-9');
    await c.polymarket.fetchMarket({ slug: 'fed-cut-march' });
    expect(parseUrl(calls[0]!.url).params.get('marketId')).toBe('mkt-9');
    expect(parseUrl(calls[1]!.url).params.get('slug')).toBe('fed-cut-march');
  });

  it('fetchEvents / fetchEvent / fetchSeries hit their verbs', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok({ id: 'e1' }), ok([]));
    const c = client(fn);
    await c.kalshi.fetchEvents({ status: 'active', sort: 'closeDate', series: 'FED' });
    await c.kalshi.fetchEvent('ev-1');
    await c.kalshi.fetchSeries({ limit: 10 });
    const events = parseUrl(calls[0]!.url);
    expect(events.path).toBe('/api/kalshi/fetchEvents');
    expect(events.params.get('sort')).toBe('closeDate');
    expect(events.params.get('series')).toBe('FED');
    expect(parseUrl(calls[1]!.url).path).toBe('/api/kalshi/fetchEvent');
    expect(parseUrl(calls[1]!.url).params.get('eventId')).toBe('ev-1');
    expect(parseUrl(calls[2]!.url).path).toBe('/api/kalshi/fetchSeries');
  });
});

describe('history + live verbs', () => {
  it('fetchOHLCV serializes resolution/start/end/limit (Date → ISO, number → ms)', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).polymarket.fetchOHLCV({
      outcomeId: 'out-1',
      resolution: '1h',
      start: new Date('2026-01-01T00:00:00.000Z'),
      end: 1767225600000,
      limit: 100,
    });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/api/polymarket/fetchOHLCV');
    expect(params.get('resolution')).toBe('1h');
    expect(params.get('start')).toBe('2026-01-01T00:00:00.000Z');
    expect(params.get('end')).toBe('1767225600000');
    expect(params.get('limit')).toBe('100');
  });

  it('fetchOrderBook and fetchTrades accept shorthand and serialize trade windows', async () => {
    const book = { bids: [], asks: [] };
    const { fn, calls } = fakeFetch(ok(book), ok([]));
    const c = client(fn);
    await c.hyperliquid.fetchOrderBook('o-1');
    await c.hyperliquid.fetchTrades({
      outcomeId: 'o-1',
      start: new Date('2026-01-01T00:00:00.000Z'),
      end: 1767225600000,
      limit: 50,
    });
    expect(parseUrl(calls[0]!.url).path).toBe('/api/hyperliquid/fetchOrderBook');
    expect(parseUrl(calls[0]!.url).params.get('outcomeId')).toBe('o-1');
    const trades = parseUrl(calls[1]!.url);
    expect(trades.params.get('outcomeId')).toBe('o-1');
    expect(trades.params.get('start')).toBe('2026-01-01T00:00:00.000Z');
    expect(trades.params.get('end')).toBe('1767225600000');
    expect(trades.params.get('limit')).toBe('50');
  });

  it('fetchOrderBooks POSTs the legacy args tuple with a JSON content type', async () => {
    const { fn, calls } = fakeFetch(ok({}));
    await client(fn).polymarket.fetchOrderBooks(['a', 'b']);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/api/polymarket/fetchOrderBooks');
    expect(call.headers['content-type']).toBe('application/json');
    expect(JSON.parse(call.body!)).toEqual({ args: [['a', 'b']] });
  });

  it('getExecutionPrice / getExecutionPriceDetailed POST [book, side, size]', async () => {
    const book = { bids: [{ price: 0.4, size: 10 }], asks: [{ price: 0.6, size: 10 }] };
    const { fn, calls } = fakeFetch(
      ok(0.6),
      ok({ price: 0.6, filledAmount: 5, fullyFilled: true }),
    );
    const c = client(fn);
    await c.kalshi.getExecutionPrice(book, 'buy', 5);
    await c.kalshi.getExecutionPriceDetailed(book, 'sell', 5);
    expect(parseUrl(calls[0]!.url).path).toBe('/api/kalshi/getExecutionPrice');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ args: [book, 'buy', 5] });
    expect(parseUrl(calls[1]!.url).path).toBe('/api/kalshi/getExecutionPriceDetailed');
    expect(JSON.parse(calls[1]!.body!)).toEqual({ args: [book, 'sell', 5] });
  });

  it('feeds.fetchHistoricalPrices GETs /api/feeds/{feed}/fetchHistoricalPrices with the window params', async () => {
    const ticker = {
      symbol: 'BTC/USD',
      asOf: '2026-07-03T05:53:44.000Z',
      provenance: { source: 'chainlink-onchain' },
    };
    const { fn, calls } = fakeFetch(ok([ticker]));
    const out = await client(fn).feeds.fetchHistoricalPrices({
      feed: 'chainlink',
      symbol: 'BTC/USD',
      fromTimestamp: 1783057991,
      untilTimestamp: 1783058024,
      maxSize: 10,
      order: 'desc',
    });
    const { path, params } = parseUrl(calls[0]!.url);
    // `feed` selects the path segment; it is NOT echoed as a query param.
    expect(path).toBe('/api/feeds/chainlink/fetchHistoricalPrices');
    expect(params.has('feed')).toBe(false);
    expect(params.get('symbol')).toBe('BTC/USD');
    expect(params.get('fromTimestamp')).toBe('1783057991');
    expect(params.get('untilTimestamp')).toBe('1783058024');
    expect(params.get('maxSize')).toBe('10');
    expect(params.get('order')).toBe('desc');
    expect(out).toEqual([ticker]); // .data is returned unwrapped
  });
});

describe('/v1 clusters, discrepancies, billing', () => {
  it('fetchClusters serializes sort/hasDiscrepancy; fetchCluster URL-encodes the id', async () => {
    const { fn, calls } = fakeFetch(ok([]), ok({ clusterId: 'c/1', members: [] }));
    const c = client(fn);
    await c.fetchClusters({ sort: 'spread', hasDiscrepancy: true, limit: 3 });
    await c.fetchCluster('c/1');
    const list = parseUrl(calls[0]!.url);
    expect(list.path).toBe('/v1/clusters');
    expect(list.params.get('hasDiscrepancy')).toBe('true');
    expect(list.params.get('sort')).toBe('spread');
    expect(parseUrl(calls[1]!.url).path).toBe('/v1/clusters/c%2F1');
  });

  it('fetchDiscrepancies passes ?live=true', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).fetchDiscrepancies({ live: true, category: 'politics' });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/discrepancies');
    expect(params.get('live')).toBe('true');
    expect(params.get('category')).toBe('politics');
  });

  it('fetchDiscrepancies passes ?expand=markets', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    await client(fn).fetchDiscrepancies({ expand: ['markets'] });
    const { path, params } = parseUrl(calls[0]!.url);
    expect(path).toBe('/v1/discrepancies');
    expect(params.get('expand')).toBe('markets');
  });

  it('fetchMappings POSTs a plain { pairs } body (not the legacy args tuple)', async () => {
    const { fn, calls } = fakeFetch(ok([]));
    const pairs = [
      { venue: 'polymarket', marketId: 'btc' },
      { venue: 'kalshi', marketId: 'btc' },
    ];
    await client(fn).fetchMappings(pairs);
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/v1/mappings');
    expect(call.headers['content-type']).toBe('application/json');
    expect(JSON.parse(call.body!)).toEqual({ pairs });
  });

  it('billing.checkout POSTs { packId } with the Bearer key', async () => {
    const { fn, calls } = fakeFetch(ok({ url: 'https://checkout.stripe.com/s/1' }));
    await client(fn).billing.checkout({ packId: 'starter' });
    const call = calls[0]!;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/v1/billing/checkout');
    expect(JSON.parse(call.body!)).toEqual({ packId: 'starter' });
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
  });
});
