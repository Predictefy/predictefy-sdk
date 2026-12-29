import { describe, expect, it, jest } from '@jest/globals';
import { Wallet, verifyMessage } from 'ethers';
import {
  NotSupportedError,
  PredictfunAccountClient,
  Predictefy,
  createVenueAccountsClient,
} from '../src/index.js';
import { normalizePredictfunOrder } from '../src/account/normalize-predictfun.js';
import { jsonResponse, parseUrl } from './helpers.js';

const API = 'https://api.predict.fun';
const READS = 'https://reads.example.test';
const API_KEY = 'predictfun-owner-api-key';
const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const AUTH_MESSAGE = 'Sign this dynamic predict.fun authentication message';
const JWT = 'predictfun-owner-jwt';

function rawOrder(id: string, overrides: Record<string, unknown> = {}) {
  return {
    order: {
      hash: `0x${id.padEnd(64, '0')}`,
      salt: '1',
      maker: new Wallet(PRIVATE_KEY).address,
      signer: new Wallet(PRIVATE_KEY).address,
      taker: '0x0000000000000000000000000000000000000000',
      tokenId: '123456789',
      makerAmount: '4200000000000000000',
      takerAmount: '10000000000000000000',
      expiration: '0',
      nonce: '0',
      feeRateBps: '200',
      side: 0,
      signatureType: 0,
      signature: '0xsigned-order',
    },
    id,
    marketId: 42,
    currency: '0x55d398326f99059fF775485246999027B3197955',
    amount: '10000000000000000000',
    amountFilled: '3000000000000000000',
    isNegRisk: false,
    isYieldBearing: false,
    strategy: 'LIMIT',
    status: 'OPEN',
    rewardEarningRate: 0,
    ...overrides,
  };
}

describe('predict.fun owner-orders account path', () => {
  it('exchanges a signed auth message, walks after cursors, dedupes, filters, and normalizes', async () => {
    const order = rawOrder('order-1');
    const otherMarket = rawOrder('order-2', {
      marketId: 99,
      order: {
        ...(order.order as Record<string, unknown>),
        tokenId: '987654321',
        makerAmount: '5000000000000000000',
        takerAmount: '3000000000000000000',
        side: 1,
      },
      amount: '5000000000000000000',
      amountFilled: '1000000000000000000',
    });
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const queue = [
      jsonResponse({ success: true, data: { message: AUTH_MESSAGE } }),
      jsonResponse({ success: true, data: { token: JWT } }),
      jsonResponse({ success: true, cursor: 'cursor-1', data: [order] }),
      jsonResponse({ success: true, cursor: null, data: [order, otherMarket] }),
    ];
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), init });
      const response = queue.shift();
      if (!response) throw new Error(`unexpected request: ${String(input)}`);
      return response;
    });
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { predictfun: { apiKey: API_KEY, privateKey: PRIVATE_KEY } },
    });

    const rows = await accounts.predictfun.fetchOpenOrders('42', 'LEGACY');

    expect(rows).toEqual([
      {
        venue: 'predictfun',
        accountId: 'owner',
        orderId: 'order-1',
        marketId: '42',
        canonicalMarketId: 'predictfun:42',
        outcomeId: '123456789',
        side: 'buy',
        orderType: 'limit',
        limitPrice: 0.42,
        originalSize: 10,
        filledSize: 3,
        remainingSize: 7,
        status: 'open',
        createdAt: null,
        updatedAt: null,
        raw: order,
      },
    ]);
    expect(calls).toHaveLength(4);

    const messageCall = calls[0]!;
    expect(parseUrl(messageCall.url)).toMatchObject({ origin: API, path: '/v1/auth/message' });
    expect(messageCall.init?.method).toBe('GET');
    expect(new Headers(messageCall.init?.headers).get('x-api-key')).toBe(API_KEY);
    expect(new Headers(messageCall.init?.headers).get('authorization')).toBeNull();

    const jwtCall = calls[1]!;
    expect(parseUrl(jwtCall.url)).toMatchObject({ origin: API, path: '/v1/auth' });
    expect(jwtCall.init?.method).toBe('POST');
    expect(new Headers(jwtCall.init?.headers).get('x-api-key')).toBe(API_KEY);
    const authBody = JSON.parse(String(jwtCall.init?.body)) as {
      signer: string;
      message: string;
      signature: string;
    };
    expect(authBody.signer).toBe(new Wallet(PRIVATE_KEY).address);
    expect(authBody.message).toBe(AUTH_MESSAGE);
    expect(verifyMessage(authBody.message, authBody.signature)).toBe(authBody.signer);

    for (const [index, call] of calls.slice(2).entries()) {
      const url = parseUrl(call.url);
      expect(url.origin).toBe(API);
      expect(url.path).toBe('/v1/orders');
      expect(url.params.get('status')).toBe('OPEN');
      expect(url.params.get('first')).toBe('100');
      expect(url.params.get('after')).toBe(index === 0 ? null : 'cursor-1');
      expect(call.init?.method).toBe('GET');
      expect(new Headers(call.init?.headers).get('x-api-key')).toBe(API_KEY);
      expect(new Headers(call.init?.headers).get('authorization')).toBe(`Bearer ${JWT}`);
      expect(call.init?.redirect).toBe('error');
    }
  });

  it('caps a cursor walk at ten pages while deduping repeated orders', async () => {
    let orderPages = 0;
    const order = rawOrder('same-order');
    const fetchImpl = jest.fn<typeof fetch>(async (input) => {
      const url = parseUrl(String(input));
      if (url.path === '/v1/auth/message') {
        return jsonResponse({ success: true, data: { message: AUTH_MESSAGE } });
      }
      if (url.path === '/v1/auth') {
        return jsonResponse({ success: true, data: { token: JWT } });
      }
      if (url.path === '/v1/orders') {
        orderPages++;
        return jsonResponse({ success: true, cursor: `cursor-${orderPages}`, data: [order] });
      }
      throw new Error(`unexpected request: ${String(input)}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { predictfun: { apiKey: API_KEY, privateKey: PRIVATE_KEY } },
    });

    await expect(accounts.predictfun.fetchOpenOrders(undefined, 'LEGACY')).resolves.toEqual([
      expect.objectContaining({ orderId: 'same-order' }),
    ]);
    expect(orderPages).toBe(10);
    expect(fetchImpl).toHaveBeenCalledTimes(12);
  });

  it('keeps hosted positions and unavailable balance resources off the local path', async () => {
    const fetchImpl = jest.fn<typeof fetch>();
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { predictfun: { apiKey: API_KEY, privateKey: PRIVATE_KEY } },
    });

    for (const request of [
      accounts.predictfun.fetchPositions(),
      accounts.predictfun.fetchBalance(),
    ]) {
      await expect(request).rejects.toBeInstanceOf(NotSupportedError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps neutral snapshots and positions hosted without leaking venue credentials', async () => {
    const accountId = new Wallet(PRIVATE_KEY).address;
    const calls: Array<{ url: string; wire: string }> = [];
    const responses = [
      jsonResponse({
        success: true,
        data: { venue: 'predictfun', accountId, capabilities: {}, positions: {} },
      }),
      jsonResponse({ success: true, data: [], nextCursor: null }),
    ];
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), wire: JSON.stringify(init) });
      return responses.shift()!;
    });
    const sdk = new Predictefy({
      apiKey: 'predictefy-read-key',
      baseUrl: READS,
      fetch: fetchImpl,
      venueFetch: fetchImpl,
      venueCredentials: { predictfun: { apiKey: API_KEY, privateKey: PRIVATE_KEY } },
    });

    await sdk.account.fetchSnapshot({ venue: 'predictfun', accountId });
    await sdk.account.fetchPositions({ venue: 'predictfun', accountId });

    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      `/v1/accounts/predictfun/${accountId}`,
      `/v1/accounts/predictfun/${accountId}/positions`,
    ]);
    expect(calls.every((call) => parseUrl(call.url).origin === READS)).toBe(true);
    expect(JSON.stringify(calls)).not.toContain(API_KEY);
    expect(JSON.stringify(calls)).not.toContain(PRIVATE_KEY);
  });

  it('routes the neutral owner facade only to predict.fun and never exposes either credential', async () => {
    const calls: Array<{ url: string; wire: string }> = [];
    const responses = [
      jsonResponse({ success: true, data: { message: AUTH_MESSAGE } }),
      jsonResponse({ success: true, data: { token: JWT } }),
      jsonResponse({ success: true, cursor: null, data: [rawOrder('facade-order')] }),
      jsonResponse({ success: true, cursor: null, data: [] }),
    ];
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), wire: JSON.stringify(init) });
      return responses.shift()!;
    });
    const sdk = new Predictefy({
      apiKey: 'predictefy-read-key',
      baseUrl: READS,
      fetch: fetchImpl,
      venueFetch: fetchImpl,
      venueCredentials: { predictfun: { apiKey: API_KEY, privateKey: PRIVATE_KEY } },
    });

    const result = await sdk.account.fetchOpenOrders({
      venue: 'predictfun',
      accountId: 'owner',
    });

    expect(result.rows).toEqual([
      expect.objectContaining({ venue: 'predictfun', orderId: 'facade-order' }),
    ]);
    expect(result.meta?.provenance).toEqual({
      source: 'venue_api',
      visibility: 'owner',
      derived: false,
    });
    expect(calls).toHaveLength(4);
    expect(parseUrl(calls[3]!.url).path).toBe('/v2/orders');
    expect(calls.every((call) => parseUrl(call.url).origin === API)).toBe(true);
    expect(calls.some((call) => call.url.startsWith(READS))).toBe(false);
    expect(JSON.stringify(calls)).not.toContain(PRIVATE_KEY);
    const predictefyWire = JSON.stringify(calls.filter((call) => call.url.startsWith(READS)));
    expect(predictefyWire).not.toContain(API_KEY);
    expect(predictefyWire).not.toContain(PRIVATE_KEY);
  });
});

type PredictfunMappingProbe = {
  marketTokenMapping(marketId: number): Promise<{ marketId: number }>;
  marketTokenMappings: Map<number, unknown>;
};

/** Serves a valid /v1/markets/{id} response for any id and counts fetches per market. */
function marketDetailFetch() {
  const fetchesByMarket = new Map<number, number>();
  const fn: typeof fetch = async (input) => {
    const marketId = Number(new URL(String(input)).pathname.split('/').pop());
    fetchesByMarket.set(marketId, (fetchesByMarket.get(marketId) ?? 0) + 1);
    return jsonResponse({
      success: true,
      data: {
        id: marketId,
        isNegRisk: false,
        isYieldBearing: false,
        feeRateBps: 200,
        outcomes: [
          { name: 'YES', indexSet: 1, onChainId: `${marketId}1` },
          { name: 'NO', indexSet: 2, onChainId: `${marketId}2` },
        ],
      },
    });
  };
  return { fn, fetchesByMarket };
}

describe('predict.fun market token mapping cache', () => {
  const credentials = { apiKey: API_KEY, privateKey: PRIVATE_KEY };

  it('stays bounded at the default cap and evicts the least recently used market', async () => {
    const { fn, fetchesByMarket } = marketDetailFetch();
    const client = new PredictfunAccountClient({
      fetchImpl: fn,
      credentials,
    }) as unknown as PredictfunMappingProbe;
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
    const client = new PredictfunAccountClient({
      fetchImpl: fn,
      credentials,
      maxMarketTokenMappings: 2,
    }) as unknown as PredictfunMappingProbe;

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
      expect(() => new PredictfunAccountClient({ maxMarketTokenMappings })).toThrow(RangeError);
    },
  );

  it('subtracts wei amounts without float drift in the remaining size', () => {
    const order = rawOrder('order-1', {
      amount: '300000000000000000',
      amountFilled: '100000000000000000',
    });
    expect(normalizePredictfunOrder(order as never)).toMatchObject({ remainingSize: 0.2 });
  });
});
