// polymarket-us-trading.test.ts — fixed Ed25519 auth vector, quantity/manual-order wire proof,
// venue-origin isolation, and typed-error coverage for the client-side Polymarket US path.
import { describe, expect, it, jest } from '@jest/globals';
import {
  NotSupportedError,
  PredictefyError,
  PolymarketUsAccountClient,
  ValidationError,
  buildPolymarketUsAuthHeaders,
  createVenueAccountsClient,
  type PolymarketUsCreateOrderParams,
} from '../src/index.js';

// Deterministic 32-byte Ed25519 seed (0x01..0x20) base64-encoded, and its 64-byte (seed||pub) form.
const SECRET_KEY_32 = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
const SECRET_KEY_64 =
  'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyB5tVYuj+ZU+UB4sRLoqYunkB+FOuaVvtfg45ELrQSWZA==';
const KEY_ID = 'pm-access-key-id';
const CLOCK_MS = 1_700_000_000_000;
const API = 'https://pmus.example.test';
const ORDER_ID = 'ord_abc123';
// Ed25519 signature of "1700000000000POST/v1/orders". Matches @noble/ed25519 (the official
// client's signer) byte-for-byte — proves the ported node:crypto auth is wire-identical.
const EXPECTED_ORDERS_SIG =
  'Vxgwmsszqmcutr+AgdAgArkRnI2wWZTdMSAm5YfoCsHvQa5Louhtsrb3Nvj5lZaigKer73ljQczjLRUXuGpYCA==';

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
  redirect?: RequestInit['redirect'];
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fetch fake that routes by url+method and records every call. */
function recordingFetch(handler: (url: string, method: string, body?: string) => Response) {
  const calls: Call[] = [];
  const fn = jest.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({
      url,
      method,
      headers: new Headers(init?.headers),
      body,
      redirect: init?.redirect,
    });
    return handler(url, method, body);
  });
  return { fn, calls };
}

describe('Polymarket US fixed auth vector', () => {
  it('signs the exact official request-auth headers for a deterministic key and clock', () => {
    const headers = buildPolymarketUsAuthHeaders(
      KEY_ID,
      SECRET_KEY_32,
      'POST',
      '/v1/orders',
      CLOCK_MS,
    );
    expect(headers).toEqual({
      'X-PM-Access-Key': KEY_ID,
      'X-PM-Timestamp': '1700000000000',
      'X-PM-Signature': EXPECTED_ORDERS_SIG,
    });
  });

  it('uses the first 32 bytes of a 64-byte secret, producing the same signature', () => {
    const headers = buildPolymarketUsAuthHeaders(
      KEY_ID,
      SECRET_KEY_64,
      'POST',
      '/v1/orders',
      CLOCK_MS,
    );
    expect(headers['X-PM-Signature']).toBe(EXPECTED_ORDERS_SIG);
  });

  it('rejects a secret that does not decode to a 32- or 64-byte Ed25519 key', () => {
    expect(() =>
      buildPolymarketUsAuthHeaders(KEY_ID, 'AAAA', 'POST', '/v1/orders', CLOCK_MS),
    ).toThrow(ValidationError);
  });
});

describe('Polymarket US order cache', () => {
  const orderParams: PolymarketUsCreateOrderParams = {
    marketId: 'will-x-happen',
    outcomeId: 'will-x-happen:long',
    side: 'buy',
    type: 'limit',
    amount: 5,
    price: 0.55,
  };

  const clientOptions = {
    baseUrl: API,
    clock: () => CLOCK_MS,
    credentials: { keyId: KEY_ID, secretKey: SECRET_KEY_32 },
  };

  it('never converts an invalid long order side into a short sale', async () => {
    const { fn, calls } = recordingFetch(() => json({ id: ORDER_ID }));
    const client = new PolymarketUsAccountClient({ ...clientOptions, fetchImpl: fn });
    await expect(
      client.createOrder({ ...orderParams, side: 'BUY' as never }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  it('uses the order quantity when the venue lookup returns blank leavesQuantity', async () => {
    const { fn } = recordingFetch((url, method) => {
      if (url === `${API}/v1/order/${ORDER_ID}` && method === 'GET') {
        return json({
          order: {
            marketSlug: orderParams.marketId,
            intent: 'ORDER_INTENT_BUY_LONG',
            price: { value: '0.550', currency: 'USD' },
            quantity: 5,
            cumQuantity: 0,
            leavesQuantity: '',
            state: 'ORDER_STATE_NEW',
          },
        });
      }
      if (url === `${API}/v1/order/${ORDER_ID}/cancel` && method === 'POST') return json({}, 400);
      throw new Error(`unexpected request: ${method} ${url}`);
    });
    const client = new PolymarketUsAccountClient({ ...clientOptions, fetchImpl: fn });

    await expect(client.cancelOrder(ORDER_ID)).rejects.toMatchObject({ status: 400 });

    // A failed cancel leaves the looked-up order in the cache.
    expect(client['ordersById'].get(ORDER_ID)).toMatchObject({ amount: 5, remaining: 5 });
  });

  it('refreshes recency on a cache hit and looks up the evicted order to cancel it', async () => {
    let created = 0;
    const { fn, calls } = recordingFetch((url, method) => {
      if (url === `${API}/v1/orders` && method === 'POST')
        return json({ id: `order-${++created}` });
      if (url === `${API}/v1/order/order-1/cancel` && method === 'POST') return json({}, 400);
      if (url === `${API}/v1/order/order-2` && method === 'GET') {
        return json({
          order: {
            marketSlug: orderParams.marketId,
            intent: 'ORDER_INTENT_BUY_LONG',
            price: { value: '0.550', currency: 'USD' },
            quantity: 5,
            cumQuantity: 1,
            leavesQuantity: 4,
            state: 'ORDER_STATE_PARTIALLY_FILLED',
          },
        });
      }
      if (url === `${API}/v1/order/order-2/cancel` && method === 'POST') return json({});
      throw new Error(`unexpected request: ${method} ${url}`);
    });
    const options = { ...clientOptions, fetchImpl: fn, maxCachedOrders: 2 };
    const client = new PolymarketUsAccountClient(options);
    const first = await client.createOrder(orderParams);
    const second = await client.createOrder(orderParams);

    // The failed cancel reads the first order without writing it back.
    await expect(client.cancelOrder(first.id)).rejects.toMatchObject({ status: 400 });
    const third = await client.createOrder(orderParams);
    const retained = [first.id, third.id];
    expect([...client['slugByOrderId'].keys()]).toEqual(retained);
    expect([...client['ordersById'].keys()]).toEqual(retained);

    const canceled = await client.cancelOrder(second.id);

    expect(canceled).toMatchObject({ id: second.id, status: 'canceled', filled: 1, remaining: 0 });
    expect(calls.slice(-2)).toMatchObject([
      { method: 'GET', url: `${API}/v1/order/${second.id}` },
      {
        method: 'POST',
        url: `${API}/v1/order/${second.id}/cancel`,
        body: JSON.stringify({ marketSlug: orderParams.marketId }),
      },
    ]);
    expect([...client['slugByOrderId'].keys()]).toEqual([third.id, second.id]);
    expect([...client['ordersById'].keys()]).toEqual([third.id, second.id]);
    expect(client['ordersById'].get(second.id)).toEqual(canceled);
  });

  it('refreshes recency when writing an existing order ID', async () => {
    const ids = ['order-1', 'order-2', 'order-1', 'order-3'];
    const fetchImpl = jest.fn<typeof fetch>(async () => json({ id: ids.shift() }));
    const options = { ...clientOptions, fetchImpl, maxCachedOrders: 2 };
    const client = new PolymarketUsAccountClient(options);

    await client.createOrder(orderParams);
    await client.createOrder(orderParams);
    const updated = await client.createOrder({ ...orderParams, amount: 7 });
    const third = await client.createOrder(orderParams);

    expect([...client['slugByOrderId'].keys()]).toEqual([updated.id, third.id]);
    expect([...client['ordersById'].keys()]).toEqual([updated.id, third.id]);
    expect(client['ordersById'].get(updated.id)?.amount).toBe(7);
  });

  it.each([
    [undefined, 4_096],
    [1, 1],
  ])(
    'keeps both maps bounded past 5,000 orders with maxCachedOrders %s',
    async (maxCachedOrders, cap) => {
      let created = 0;
      const fetchImpl = jest.fn<typeof fetch>(async () => json({ id: `order-${++created}` }));
      const options = { ...clientOptions, fetchImpl, maxCachedOrders };
      const client = new PolymarketUsAccountClient(options);

      for (let i = 1; i <= 5_001; i++) {
        await client.createOrder(orderParams);
        expect(client['slugByOrderId'].size).toBe(Math.min(i, cap));
        expect(client['ordersById'].size).toBe(Math.min(i, cap));
      }
    },
  );

  it.each([0, -1, 1.5, NaN, Infinity, null, '2'])('rejects maxCachedOrders %s', (invalid) => {
    const options = { maxCachedOrders: invalid as number };
    expect(() => new PolymarketUsAccountClient(options)).toThrow(RangeError);
  });

  it.each([undefined, 1, 2 ** 53])('accepts maxCachedOrders %s', (maxCachedOrders) => {
    const options = { ...clientOptions, maxCachedOrders };
    expect(() => new PolymarketUsAccountClient(options)).not.toThrow();
  });
});

describe('Polymarket US venue-direct trading', () => {
  it.each<[string, 'buy' | 'sell', number, string]>([
    ['long', 'buy', 0.5509, '0.550'],
    ['long', 'sell', 0.5501, '0.551'],
    ['short', 'buy', 0.5509, '0.450'],
    ['short', 'sell', 0.5501, '0.449'],
  ])('rounds a %s %s within the caller limit', async (outcome, side, price, value) => {
    const { fn, calls } = recordingFetch(() => json({ id: ORDER_ID }));
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { polymarketUs: { keyId: KEY_ID, secretKey: SECRET_KEY_32 } },
    });
    await accounts.polymarketUs.createOrder({
      marketId: 'm',
      outcomeId: `m:${outcome}`,
      side,
      type: 'limit',
      amount: 1,
      price,
    });
    expect(JSON.parse(calls[0]!.body!).price.value).toBe(value);
  });

  it('signs locally, creates a long limit order with quantity-as-contracts, and cancels venue-only', async () => {
    const { fn, calls } = recordingFetch((url, method) => {
      if (url === `${API}/v1/orders` && method === 'POST') return json({ id: ORDER_ID });
      if (url === `${API}/v1/order/${ORDER_ID}/cancel` && method === 'POST') return json({});
      throw new Error(`unexpected request: ${method} ${url}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      polymarketUsBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: { polymarketUs: { keyId: KEY_ID, secretKey: SECRET_KEY_32 } },
    });

    const placed = await accounts.polymarketUs.createOrder({
      marketId: 'will-x-happen',
      outcomeId: 'will-x-happen:long',
      side: 'buy',
      type: 'limit',
      amount: 10,
      price: 0.55,
    });
    const canceled = await accounts.polymarketUs.cancelOrder(placed.id);

    expect(placed).toMatchObject({
      id: ORDER_ID,
      marketId: 'will-x-happen',
      outcomeId: 'will-x-happen:long',
      side: 'buy',
      type: 'limit',
      price: 0.55,
      amount: 10,
      status: 'open',
      filled: 0,
      remaining: 10,
      timestamp: CLOCK_MS,
    });
    expect(canceled).toMatchObject({ id: ORDER_ID, status: 'canceled', remaining: 0 });

    const create = calls.find((c) => c.url === `${API}/v1/orders`)!;
    const cancel = calls.find((c) => c.url === `${API}/v1/order/${ORDER_ID}/cancel`)!;
    const createBody = JSON.parse(create.body ?? '{}') as Record<string, unknown>;

    // Contracts go on `quantity`; the venue's cash field is never present.
    expect(createBody.quantity).toBe(10);
    expect('cashOrderQty' in createBody).toBe(false);
    expect(createBody).toMatchObject({
      marketSlug: 'will-x-happen',
      intent: 'ORDER_INTENT_BUY_LONG',
      type: 'ORDER_TYPE_LIMIT',
      tif: 'TIME_IN_FORCE_GOOD_TILL_CANCEL',
      manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
      price: { value: '0.550', currency: 'USD' },
    });
    // The wired client auth matches the fixed vector exactly.
    expect(create.headers.get('X-PM-Access-Key')).toBe(KEY_ID);
    expect(create.headers.get('X-PM-Timestamp')).toBe('1700000000000');
    expect(create.headers.get('X-PM-Signature')).toBe(EXPECTED_ORDERS_SIG);

    // Signed requests never follow a redirect to another origin.
    expect(create.redirect).toBe('error');
    expect(cancel.redirect).toBe('error');

    // Cancel supplies the SDK-required marketSlug and no cash field.
    expect(JSON.parse(cancel.body ?? '{}')).toEqual({ marketSlug: 'will-x-happen' });
    expect(cancel.headers.get('X-PM-Signature')).toBe(
      buildPolymarketUsAuthHeaders(
        KEY_ID,
        SECRET_KEY_32,
        'POST',
        `/v1/order/${ORDER_ID}/cancel`,
        CLOCK_MS,
      )['X-PM-Signature'],
    );

    // Every request went only to the configured Polymarket US origin, and no cash field leaked.
    expect(calls.every((c) => c.url.startsWith(API))).toBe(true);
    expect(JSON.stringify(calls)).not.toContain('cashOrderQty');
  });

  it('submits short orders at the long-side price (1 - price)', async () => {
    const { fn, calls } = recordingFetch((url, method) => {
      if (url === `${API}/v1/orders` && method === 'POST') return json({ id: ORDER_ID });
      throw new Error(`unexpected request: ${method} ${url}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      polymarketUsBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: { polymarketUs: { keyId: KEY_ID, secretKey: SECRET_KEY_32 } },
    });

    await accounts.polymarketUs.createOrder({
      marketId: 'will-x-happen',
      outcomeId: 'will-x-happen:short',
      side: 'buy',
      type: 'limit',
      amount: 3,
      price: 0.4,
    });

    const createBody = JSON.parse(calls[0]?.body ?? '{}') as Record<string, unknown>;
    expect(createBody).toMatchObject({
      intent: 'ORDER_INTENT_BUY_SHORT',
      quantity: 3,
      price: { value: '0.600', currency: 'USD' },
    });
    expect('cashOrderQty' in createBody).toBe(false);
  });

  it('recovers the market slug via a venue lookup when canceling an uncached order', async () => {
    const { fn, calls } = recordingFetch((url, method) => {
      if (url === `${API}/v1/order/${ORDER_ID}` && method === 'GET') {
        return json({
          order: {
            marketSlug: 'will-x-happen',
            intent: 'ORDER_INTENT_SELL_LONG',
            price: { value: '0.700', currency: 'USD' },
            quantity: 5,
            cumQuantity: 1,
            leavesQuantity: 4,
            state: 'ORDER_STATE_NEW',
          },
        });
      }
      if (url === `${API}/v1/order/${ORDER_ID}/cancel` && method === 'POST') return json({});
      throw new Error(`unexpected request: ${method} ${url}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      polymarketUsBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: { polymarketUs: { keyId: KEY_ID, secretKey: SECRET_KEY_32 } },
    });

    const canceled = await accounts.polymarketUs.cancelOrder(ORDER_ID);

    expect(canceled).toMatchObject({
      id: ORDER_ID,
      marketId: 'will-x-happen',
      outcomeId: 'will-x-happen:long',
      side: 'sell',
      price: 0.7,
      amount: 5,
      status: 'canceled',
      remaining: 0,
    });
    const cancel = calls.find((c) => c.method === 'POST')!;
    expect(JSON.parse(cancel.body ?? '{}')).toEqual({ marketSlug: 'will-x-happen' });
    expect(calls.every((c) => c.url.startsWith(API))).toBe(true);
  });

  it('rejects unsafe or undocumented mappings with typed errors', async () => {
    const accounts = createVenueAccountsClient({
      venueCredentials: { polymarketUs: { keyId: KEY_ID, secretKey: SECRET_KEY_32 } },
    });

    // Market orders are unproven under the official cash-sized shape this path never sends.
    await expect(
      accounts.polymarketUs.createOrder({
        marketId: 'will-x-happen',
        outcomeId: 'will-x-happen:long',
        side: 'buy',
        type: 'market',
        amount: 1,
      }),
    ).rejects.toBeInstanceOf(NotSupportedError);

    // Out-of-band price is rejected, not clamped.
    await expect(
      accounts.polymarketUs.createOrder({
        marketId: 'will-x-happen',
        outcomeId: 'will-x-happen:long',
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: 1.5,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    // A mismatched outcome suffix is rejected before any signing.
    await expect(
      accounts.polymarketUs.createOrder({
        marketId: 'will-x-happen',
        outcomeId: 'other-market:long',
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: 0.5,
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(accounts.polymarketUs.fetchClosedOrders()).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
    });
  });

  it('requires keyId and secretKey before signing any request', async () => {
    const accounts = createVenueAccountsClient({});
    await expect(
      accounts.polymarketUs.createOrder({
        marketId: 'will-x-happen',
        outcomeId: 'will-x-happen:long',
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: 0.5,
      }),
    ).rejects.toMatchObject({ constructor: PredictefyError, code: 'VENUE_CREDENTIALS_REQUIRED' });
  });
});
