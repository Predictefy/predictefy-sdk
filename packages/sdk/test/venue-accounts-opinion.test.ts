import { describe, expect, it } from '@jest/globals';
import {
  OpinionAccountClient,
  Predictefy,
  ValidationError,
  createVenueAccountsClient,
} from '../src/index.js';
import { fakeFetch, jsonResponse, parseUrl } from './helpers.js';

const API_KEY = 'opinion-owner-api-key';

function rawOrder(orderId: string, overrides: Record<string, unknown> = {}) {
  return {
    orderId,
    status: 1,
    statusEnum: 'Pending',
    marketId: 42,
    side: 1,
    sideEnum: 'Buy',
    tradingMethod: 2,
    tradingMethodEnum: 'Limit',
    outcome: 'Yes',
    outcomeSide: 1,
    outcomeSideEnum: 'Yes',
    price: '0.42',
    orderShares: '10',
    orderAmount: '4.2',
    filledShares: '3',
    filledAmount: '1.26',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_086_400_000,
    ...overrides,
  };
}

describe('Opinion owner-orders account path', () => {
  it('pages pending orders at limit 20 and normalizes the SDK account order shape', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => rawOrder(`order-${index + 1}`));
    const finalOrder = rawOrder('order-21', {
      marketId: 99,
      side: 2,
      sideEnum: 'Sell',
      filledShares: '10',
    });
    const { fn, calls } = fakeFetch(
      jsonResponse({ code: 0, msg: 'success', result: { total: 21, list: firstPage } }),
      jsonResponse({ code: 0, msg: 'success', result: { total: 21, list: [finalOrder] } }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { opinion: { apiKey: API_KEY } },
    });

    const orders = await accounts.opinion.fetchOpenOrders('42');

    expect(orders).toHaveLength(21);
    expect(orders[0]).toEqual({
      venue: 'opinion',
      accountId: 'owner',
      orderId: 'order-1',
      marketId: '42',
      canonicalMarketId: 'opinion:42',
      outcomeId: null,
      side: 'buy',
      orderType: 'limit',
      limitPrice: 0.42,
      originalSize: 10,
      filledSize: 3,
      remainingSize: 7,
      status: 'pending',
      createdAt: '2023-11-14T22:13:20.000Z',
      updatedAt: null,
      raw: firstPage[0],
    });
    expect(orders[20]).toEqual(
      expect.objectContaining({
        orderId: 'order-21',
        marketId: '99',
        side: 'sell',
        remainingSize: 0,
      }),
    );

    expect(calls).toHaveLength(2);
    for (const [index, call] of calls.entries()) {
      const url = parseUrl(call.url);
      expect(url.origin).toBe('https://openapi.opinion.trade');
      expect(url.path).toBe('/openapi/order');
      expect(url.params.get('page')).toBe(String(index + 1));
      expect(url.params.get('limit')).toBe('20');
      expect(url.params.get('marketId')).toBe('42');
      expect(url.params.get('chainId')).toBe('56');
      expect(url.params.get('status')).toBe('1');
      expect(call.method).toBe('GET');
      expect(call.headers.apikey).toBe(API_KEY);
    }
    expect(calls.filter((call) => call.headers.apikey === API_KEY)).toHaveLength(calls.length);
  });

  it('uses the documented historical and all-order status filters', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ code: 0, msg: 'success', result: { total: 0, list: [] } }),
      jsonResponse({ code: 0, msg: 'success', result: { total: 0, list: [] } }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { opinion: { apiKey: API_KEY, chainId: 56 } },
    });

    await expect(accounts.opinion.fetchClosedOrders()).resolves.toEqual([]);
    await expect(accounts.opinion.fetchAllOrders()).resolves.toEqual([]);

    expect(parseUrl(calls[0]!.url).params.get('status')).toBe('2,3,4,5');
    expect(parseUrl(calls[1]!.url).params.get('status')).toBe('1,2,3,4,5');
  });

  it('fetches an encoded owner order detail and preserves its related trades in raw', async () => {
    const order = rawOrder('order/42', {
      status: 2,
      statusEnum: 'Finished',
      trades: [{ tradeNo: 'trade-1', txHash: '0xabc', shares: '3' }],
    });
    const { fn, calls } = fakeFetch(
      jsonResponse({ code: 0, msg: 'success', result: { orderData: order } }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { opinion: { apiKey: API_KEY } },
    });

    await expect(accounts.opinion.fetchOrder('order/42', { apiKey: API_KEY })).resolves.toEqual(
      expect.objectContaining({
        orderId: 'order/42',
        status: 'finished',
        raw: order,
      }),
    );
    expect(parseUrl(calls[0]!.url).path).toBe('/openapi/order/order%2F42');
    expect(calls[0]!.headers.apikey).toBe(API_KEY);
  });

  it('validates wallet addresses strictly before making direct Opinion account reads', async () => {
    const { fn, calls } = fakeFetch();
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { opinion: { apiKey: API_KEY } },
    });

    for (const request of [
      accounts.opinion.fetchPositions('not-an-address'),
      accounts.opinion.fetchMyTrades('not-an-address'),
      accounts.opinion.fetchBalance('not-an-address'),
    ]) {
      await expect(request).rejects.toMatchObject({
        constructor: ValidationError,
        code: 'VALIDATION_ERROR',
        exchange: 'opinion',
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('routes the unified owner open-orders resource directly to Opinion', async () => {
    const order = rawOrder('order-local');
    const { fn, calls } = fakeFetch(
      jsonResponse({ code: 0, msg: 'success', result: { total: 1, list: [order] } }),
    );
    const sdk = new Predictefy({
      apiKey: 'predictefy-read-key',
      baseUrl: 'https://reads.example.test',
      fetch: fn,
      venueFetch: fn,
      venueCredentials: { opinion: { apiKey: API_KEY } },
    });

    const result = await sdk.account.fetchOpenOrders({ venue: 'opinion', accountId: 'owner' });

    expect(result.rows).toEqual([
      expect.objectContaining({ venue: 'opinion', accountId: 'owner', orderId: 'order-local' }),
    ]);
    expect(result.meta).toEqual({
      asOf: null,
      provenance: { source: 'venue_api', visibility: 'owner', derived: false },
      cached: false,
    });
    expect(calls).toHaveLength(1);
    expect(parseUrl(calls[0]!.url).origin).toBe('https://openapi.opinion.trade');
    expect(JSON.stringify(calls)).not.toContain('predictefy-read-key');
  });
});

type OpinionMappingProbe = {
  marketTokenMapping(marketId: number): Promise<{ marketId: number }>;
  marketTokenMappings: Map<number, unknown>;
};

/** Serves a valid market-detail response for any /market/{id} and counts fetches per market. */
function marketDetailFetch() {
  const fetchesByMarket = new Map<number, number>();
  const fn: typeof fetch = async (input) => {
    const marketId = Number(new URL(String(input)).pathname.split('/').pop());
    fetchesByMarket.set(marketId, (fetchesByMarket.get(marketId) ?? 0) + 1);
    return jsonResponse({
      errno: 0,
      errmsg: '',
      result: {
        data: { marketId, yesTokenId: `${marketId}1`, noTokenId: `${marketId}2` },
      },
    });
  };
  return { fn, fetchesByMarket };
}

describe('Opinion market token mapping cache', () => {
  it('stays bounded at the default cap and evicts the least recently used market', async () => {
    const { fn, fetchesByMarket } = marketDetailFetch();
    const client = new OpinionAccountClient({
      fetchImpl: fn,
      credentials: { apiKey: API_KEY },
    }) as unknown as OpinionMappingProbe;
    const cap = 1_000;

    for (let marketId = 1; marketId <= cap; marketId++) await client.marketTokenMapping(marketId);
    await client.marketTokenMapping(1); // hot market: refreshes recency, no fetch
    for (let marketId = cap + 1; marketId <= cap + 50; marketId++) {
      await client.marketTokenMapping(marketId);
      expect(client.marketTokenMappings.size).toBeLessThanOrEqual(cap);
    }

    expect(client.marketTokenMappings.size).toBe(cap);
    await client.marketTokenMapping(1);
    expect(fetchesByMarket.get(1)).toBe(1);
    await client.marketTokenMapping(2); // oldest untouched market was evicted
    expect(fetchesByMarket.get(2)).toBe(2);
  });

  it('honours a custom maxMarketTokenMappings with true LRU order', async () => {
    const { fn, fetchesByMarket } = marketDetailFetch();
    const client = new OpinionAccountClient({
      fetchImpl: fn,
      credentials: { apiKey: API_KEY },
      maxMarketTokenMappings: 2,
    }) as unknown as OpinionMappingProbe;

    await client.marketTokenMapping(1);
    await client.marketTokenMapping(2);
    await client.marketTokenMapping(1); // 2 is now the least recently used
    await client.marketTokenMapping(3); // evicts 2
    await client.marketTokenMapping(1);
    expect(fetchesByMarket.get(1)).toBe(1);
    await client.marketTokenMapping(2);
    expect(fetchesByMarket.get(2)).toBe(2);
    expect(client.marketTokenMappings.size).toBe(2);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
    'rejects maxMarketTokenMappings=%s with a RangeError',
    (maxMarketTokenMappings) => {
      expect(() => new OpinionAccountClient({ maxMarketTokenMappings })).toThrow(RangeError);
    },
  );
});
