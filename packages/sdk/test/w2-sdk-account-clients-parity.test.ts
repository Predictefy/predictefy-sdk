import {
  createHash,
  createHmac,
  createPublicKey,
  verify,
  webcrypto,
  type KeyObject,
} from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { AbiCoder, Interface } from 'ethers';
import {
  NetworkError,
  NovigAccountClient,
  PolymarketUsAccountClient,
  PredictefyError,
  UnauthorizedError,
  ValidationError,
  buildMyriadOrder,
  buildPolymarketUsAuthHeaders,
  createVenueAccountsClient,
  signMyriadOrder,
} from '../src/index.js';
import {
  loadObStoredOrder,
  parseObOrderUint,
  parseObStoredRawOrder,
  parseObUintString,
  resolveObOrderQuantities,
} from '../src/venue-accounts/ob-order-reads.js';
import { BSC_USD1_ADDRESS, BSC_USDT_ADDRESS } from '../src/venue-accounts/bsc-wallet-reads.js';

interface RecordedCall {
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

function recordingFetch(handler: (call: RecordedCall) => Response) {
  const calls: RecordedCall[] = [];
  const fn = jest.fn<typeof fetch>(async (input, init) => {
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      redirect: init?.redirect,
    };
    calls.push(call);
    return handler(call);
  });
  return { fn, calls };
}

const CLOCK_MS = 1_755_000_000_000;
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

describe('Wave 2 PolymarketUsAccountClient parity', () => {
  const API = 'https://pmus.example.test';
  const KEY_ID = 'pm-key-1';
  const SECRET_32 = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
  const TRANSIENT_KEY = 'pm-transient-key';
  const TRANSIENT_SECRET = 'ICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA=';

  it.each<[undefined | 'GTC' | 'IOC' | 'FOK', string, 'open' | 'pending', number]>([
    [undefined, 'TIME_IN_FORCE_GOOD_TILL_CANCEL', 'open', 4],
    ['GTC', 'TIME_IN_FORCE_GOOD_TILL_CANCEL', 'open', 4],
    ['IOC', 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL', 'pending', 0],
    ['FOK', 'TIME_IN_FORCE_FILL_OR_KILL', 'pending', 0],
  ])(
    'submits limit orders with timeInForce %s -> %s and status %s',
    async (timeInForce, expectedWire, expectedStatus, expectedRemaining) => {
      const { fn, calls } = recordingFetch((call) => {
        const path = new URL(call.url).pathname;
        if (path === '/v1/orders') return json({ id: 'ord-tif-1' });
        if (path === '/v1/order/ord-tif-1') {
          return json({
            order: {
              id: 'ord-tif-1',
              marketSlug: 'btc-100k',
              intent: 'ORDER_INTENT_BUY_LONG',
              price: { value: '0.620', currency: 'USD' },
              quantity: 4,
              cumQuantity: 0,
              leavesQuantity: 0,
              state: 'ORDER_STATE_CANCELED',
            },
          });
        }
        if (path === '/v1/order/ord-tif-1/cancel') return json({});
        throw new Error(`unexpected ${call.method} ${call.url}`);
      });
      const client = new PolymarketUsAccountClient({
        baseUrl: API,
        clock: () => CLOCK_MS,
        fetchImpl: fn,
        credentials: { keyId: KEY_ID, secretKey: SECRET_32 },
      });

      const created = await client.createOrder({
        marketId: 'btc-100k',
        outcomeId: 'btc-100k:long',
        side: 'buy',
        type: 'limit',
        amount: 4,
        price: 0.62,
        ...(timeInForce === undefined ? {} : { timeInForce }),
      });

      const body = JSON.parse(calls[0]!.body ?? '{}');
      expect(body.tif).toBe(expectedWire);
      expect(calls[0]!.redirect).toBe('error');
      expect(created).toMatchObject({
        id: 'ord-tif-1',
        amount: 4,
        status: expectedStatus,
        filled: 0,
        remaining: expectedRemaining,
      });

      // Immediate orders must not be cached as resting open orders, so cancel reconciles via GET.
      await client.cancelOrder('ord-tif-1');
      const lookedUp = calls.some(
        (c) => c.method === 'GET' && new URL(c.url).pathname === '/v1/order/ord-tif-1',
      );
      expect(lookedUp).toBe(expectedStatus === 'pending');
    },
  );

  it.each(['GTD', 'constructor', 'toString', '__proto__'])(
    'rejects unsupported or inherited timeInForce %s before signing or fetching',
    async (badTif) => {
      const { fn, calls } = recordingFetch(() => json({ id: 'unused' }));
      const client = new PolymarketUsAccountClient({
        baseUrl: API,
        clock: () => CLOCK_MS,
        fetchImpl: fn,
        credentials: { keyId: KEY_ID, secretKey: SECRET_32 },
      });

      await expect(
        client.createOrder({
          marketId: 'btc-100k',
          outcomeId: 'btc-100k:long',
          side: 'buy',
          type: 'limit',
          amount: 2,
          price: 0.5,
          timeInForce: badTif as 'GTC',
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(calls).toHaveLength(0);
    },
  );

  it('reads balances, positions (map and array), openOrders, order/refresh, and fills with signed headers', async () => {
    const { fn, calls } = recordingFetch((call) => {
      const url = new URL(call.url);
      if (url.pathname === '/v1/account/balances') {
        return json({
          balances: [{ currency: 'USD', currentBalance: '250.50', buyingPower: '200.25' }],
        });
      }
      if (url.pathname === '/v1/portfolio/positions') {
        return json({
          positions: {
            'btc-100k': {
              netPosition: '-10',
              cost: { value: '3.50', currency: 'USD' },
              cashValue: { value: '4.00', currency: 'USD' },
              realized: { value: '0.25', currency: 'USD' },
            },
          },
        });
      }
      if (url.pathname === '/v1/orders/open') {
        return json({
          orders: [
            {
              id: 'ord-open-1',
              marketSlug: 'btc-100k',
              intent: 'ORDER_INTENT_BUY_SHORT',
              price: { value: '0.650', currency: 'USD' },
              quantity: 10,
              cumQuantity: 2,
              leavesQuantity: 8,
              state: 'ORDER_STATE_PARTIALLY_FILLED',
            },
          ],
        });
      }
      if (url.pathname === '/v1/order/ord-open-1') {
        return json({
          order: {
            id: 'ord-open-1',
            marketSlug: 'btc-100k',
            intent: 'ORDER_INTENT_BUY_SHORT',
            price: { value: '0.650', currency: 'USD' },
            quantity: 10,
            cumQuantity: 10,
            leavesQuantity: 0,
            state: 'ORDER_STATE_FILLED',
          },
        });
      }
      if (url.pathname === '/v1/portfolio/activities') {
        return json({
          activities: [
            { id: 'dep-1', type: 'ACTIVITY_TYPE_DEPOSIT', amount: '100' },
            {
              id: 'act-1',
              type: 'ACTIVITY_TYPE_TRADE',
              trade: {
                id: 'fill-1',
                orderId: 'ord-open-1',
                marketSlug: 'btc-100k',
                intent: 'ORDER_INTENT_BUY_SHORT',
                price: { value: '0.650', currency: 'USD' },
                qty: '5',
                fee: { value: '0.05', currency: 'USD' },
                createTime: '2026-12-30T12:00:00.000Z',
              },
            },
          ],
        });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const client = new PolymarketUsAccountClient({
      baseUrl: API,
      clock: () => CLOCK_MS,
      fetchImpl: fn,
      credentials: { keyId: KEY_ID, secretKey: SECRET_32 },
    });

    const balances = await client.fetchBalances();
    const positions = await client.fetchPositions({ marketId: 'btc-100k', limit: 20 });
    const openOrders = await client.fetchOpenOrders('btc-100k', { limit: 10 });
    const refreshed = await client.refreshOrderStatus('ord-open-1');
    const fills = await client.fetchFills({ marketId: 'btc-100k', limit: 5 });

    expect(balances).toEqual([
      expect.objectContaining({
        venue: 'polymarket_us',
        accountId: 'owner',
        currency: 'USD',
        kind: 'cash',
        total: 250.5,
        available: 200.25,
        locked: 50.25,
      }),
    ]);
    expect(positions).toEqual([
      expect.objectContaining({
        venue: 'polymarket_us',
        marketId: 'btc-100k',
        outcomeId: 'btc-100k:short',
        side: 'short',
        size: 10,
        avgEntryPrice: 0.35,
        markPrice: 0.4,
        realizedPnl: 0.25,
        status: 'open',
      }),
    ]);
    expect(openOrders).toEqual([
      expect.objectContaining({
        id: 'ord-open-1',
        marketId: 'btc-100k',
        outcomeId: 'btc-100k:short',
        side: 'buy',
        price: 0.35,
        amount: 10,
        filled: 2,
        remaining: 8,
        status: 'open',
      }),
    ]);
    expect(refreshed).toMatchObject({
      id: 'ord-open-1',
      price: 0.35,
      filled: 10,
      remaining: 0,
      status: 'filled',
    });
    expect(fills).toEqual([
      expect.objectContaining({
        venue: 'polymarket_us',
        fillId: 'fill-1',
        orderId: 'ord-open-1',
        marketId: 'btc-100k',
        outcomeId: 'btc-100k:short',
        side: 'buy',
        price: 0.35,
        size: 5,
        fee: 0.05,
        filledAt: '2026-12-30T12:00:00.000Z',
      }),
    ]);

    // Verify exact pathname signing (query string excluded) on every request.
    for (const call of calls) {
      const url = new URL(call.url);
      const expected = buildPolymarketUsAuthHeaders(
        KEY_ID,
        SECRET_32,
        call.method,
        url.pathname,
        CLOCK_MS,
      );
      expect(call.headers.get('X-PM-Access-Key')).toBe(expected['X-PM-Access-Key']);
      expect(call.headers.get('X-PM-Timestamp')).toBe(expected['X-PM-Timestamp']);
      expect(call.headers.get('X-PM-Signature')).toBe(expected['X-PM-Signature']);
      expect(call.redirect).toBe('error');
    }
    expect(new URL(calls[2]!.url).searchParams.get('slugs')).toBe('btc-100k');
    expect(new URL(calls[4]!.url).searchParams.get('types')).toBe('ACTIVITY_TYPE_TRADE');
  });

  it('supports transient per-call credentials without retaining them on an unconfigured client', async () => {
    const { fn, calls } = recordingFetch(() =>
      json({ balances: [{ currency: 'USD', currentBalance: '10', buyingPower: '10' }] }),
    );
    const client = new PolymarketUsAccountClient({
      baseUrl: API,
      clock: () => CLOCK_MS,
      fetchImpl: fn,
    });

    await expect(
      client.fetchBalances({ credentials: { keyId: TRANSIENT_KEY, secretKey: TRANSIENT_SECRET } }),
    ).resolves.toHaveLength(1);
    expect(calls[0]!.headers.get('X-PM-Access-Key')).toBe(TRANSIENT_KEY);

    // Subsequent call without credentials must fail closed (transient secret was never stored).
    await expect(client.fetchBalances()).rejects.toMatchObject({
      constructor: PredictefyError,
      code: 'VENUE_CREDENTIALS_REQUIRED',
    });
  });

  it('respects second-argument per-call credentials when fetchOpenOrders receives an options object first', async () => {
    const { fn, calls } = recordingFetch(() => json({ orders: [] }));
    const client = new PolymarketUsAccountClient({
      baseUrl: API,
      clock: () => CLOCK_MS,
      fetchImpl: fn,
      credentials: { keyId: KEY_ID, secretKey: SECRET_32 },
    });

    await client.fetchOpenOrders(
      { marketId: 'btc-100k', limit: 5 },
      { credentials: { keyId: TRANSIENT_KEY, secretKey: TRANSIENT_SECRET } },
    );
    await client.fetchOpenOrders({ marketId: 'btc-100k' });

    const firstUrl = new URL(calls[0]!.url);
    expect(firstUrl.searchParams.get('slugs')).toBe('btc-100k');
    expect(firstUrl.searchParams.get('limit')).toBe('5');
    expect(calls[0]!.headers.get('X-PM-Access-Key')).toBe(TRANSIENT_KEY);
    expect(calls[1]!.headers.get('X-PM-Access-Key')).toBe(KEY_ID);
  });

  it('fails closed on invalid inputs, sparse arrays, mismatched order ids, and upstream 500s', async () => {
    const { fn } = recordingFetch((call) => {
      const path = new URL(call.url).pathname;
      if (path === '/v1/order/ord-mismatch') {
        return json({
          order: {
            id: 'different-order',
            marketSlug: 'm',
            intent: 'ORDER_INTENT_BUY_LONG',
            price: { value: '0.500', currency: 'USD' },
            quantity: 1,
          },
        });
      }
      if (path === '/v1/account/balances') return json({ error: 'upstream boom' }, 500);
      if (path === '/v1/orders/open') return json({ orders: [null] });
      if (path === '/v1/portfolio/positions') return json({ positions: 'bad' });
      return json({ activities: null });
    });
    const client = new PolymarketUsAccountClient({
      baseUrl: API,
      clock: () => CLOCK_MS,
      fetchImpl: fn,
      credentials: { keyId: KEY_ID, secretKey: SECRET_32 },
    });

    await expect(client.fetchOrder('')).rejects.toBeInstanceOf(ValidationError);
    await expect(client.fetchOrder('../secret')).rejects.toBeInstanceOf(ValidationError);
    await expect(client.fetchOpenOrders({ limit: 0 })).rejects.toBeInstanceOf(ValidationError);
    await expect(client.fetchOrder('ord-mismatch')).rejects.toBeInstanceOf(NetworkError);
    await expect(client.fetchBalances()).rejects.toMatchObject({ status: 500 });
    await expect(client.fetchOpenOrders()).rejects.toBeInstanceOf(NetworkError);
    await expect(client.fetchPositions()).rejects.toBeInstanceOf(NetworkError);
    await expect(client.fetchFills()).rejects.toBeInstanceOf(NetworkError);
  });
});

describe('Wave 2 NovigAccountClient V3 parity', () => {
  const API = 'https://novig.example.test';
  const KEY_ID = '8f14e45f-ceea-467a-9b1c-3f2a51c8d7e0';
  const SUB_KEY = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  async function ed25519KeyPair(): Promise<{
    privateKey: webcrypto.CryptoKey;
    publicKey: KeyObject;
  }> {
    const pair = (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, false, [
      'sign',
      'verify',
    ])) as webcrypto.CryptoKeyPair;
    const spki = await webcrypto.subtle.exportKey('spki', pair.publicKey);
    return {
      privateKey: pair.privateKey,
      publicKey: createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }),
    };
  }

  async function p256KeyPair(): Promise<{
    privateKey: webcrypto.CryptoKey;
    publicKey: KeyObject;
  }> {
    const pair = (await webcrypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify'],
    )) as webcrypto.CryptoKeyPair;
    const spki = await webcrypto.subtle.exportKey('spki', pair.publicKey);
    return {
      privateKey: pair.privateKey,
      publicKey: createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }),
    };
  }

  it('signs V3 GET reads with canonical query sorting and verifies Ed25519 & P-256 signatures', async () => {
    const ed = await ed25519KeyPair();
    const p256 = await p256KeyPair();

    const { fn, calls } = recordingFetch((call) => {
      const url = new URL(call.url);
      if (url.pathname === '/v3/account/balance') return json({ balance: '1234.50000' });
      if (url.pathname === `/v3/account/subaccounts/${SUB_KEY}/balance`) {
        return json({ balance: '500.00000', available: '450.00000', locked: '50.00000' });
      }
      if (url.pathname === '/v3/portfolio/positions') {
        return json({
          [SUB_KEY]: [
            {
              outcomeId: 'out-1',
              marketId: 'mkt-1',
              qty: 10,
              cost: '6.20000',
              last: '0.665',
            },
          ],
        });
      }
      if (url.pathname === '/v3/orders') {
        return json([
          {
            orderId: 'ord-1',
            marketId: 'mkt-1',
            outcomeId: 'out-1',
            price: '0.665',
            originalQty: 20,
            remaining: 15,
            status: 'OPEN',
            createdAt: '2026-12-30T10:00:00.000Z',
          },
        ]);
      }
      if (url.pathname === '/v3/portfolio/fills') {
        return json([
          {
            fillId: 'fill-1',
            orderId: 'ord-1',
            marketId: 'mkt-1',
            outcomeId: 'out-1',
            price: '0.665',
            qty: 5,
            fee: '0.01500',
            timestamp: '2026-12-30T10:01:00.000Z',
          },
        ]);
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      novigBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: { novig: { keyId: KEY_ID, privateKey: ed.privateKey } },
    });

    const bal = await accounts.novig.fetchBalances();
    const subBal = await accounts.novig.fetchBalances({
      subaccountKeyId: SUB_KEY,
      credentials: { keyId: SUB_KEY, privateKey: p256.privateKey },
    });
    const positions = await accounts.novig.fetchPositions({ marketId: 'mkt-1', limit: 50 });
    const orders = await accounts.novig.fetchOpenOrders({ marketId: 'mkt-1', limit: 25 });
    const fills = await accounts.novig.fetchFills({ orderId: 'ord-1' });

    expect(bal).toEqual([
      expect.objectContaining({
        venue: 'novig',
        accountId: 'owner',
        currency: 'USD',
        total: 1234.5,
        available: 1234.5,
        locked: 0,
      }),
    ]);
    expect(subBal).toEqual([
      expect.objectContaining({
        venue: 'novig',
        accountId: SUB_KEY,
        total: 500,
        available: 450,
        locked: 50,
      }),
    ]);
    expect(positions).toEqual([
      expect.objectContaining({
        venue: 'novig',
        accountId: SUB_KEY,
        marketId: 'mkt-1',
        outcomeId: 'out-1',
        size: 10,
        avgEntryPrice: 0.62,
        markPrice: 0.665,
        status: 'open',
      }),
    ]);
    expect(orders).toEqual([
      expect.objectContaining({
        venue: 'novig',
        orderId: 'ord-1',
        marketId: 'mkt-1',
        limitPrice: 0.665,
        originalSize: 20,
        filledSize: 5,
        remainingSize: 15,
        status: 'open',
      }),
    ]);
    expect(fills).toEqual([
      expect.objectContaining({
        venue: 'novig',
        fillId: 'fill-1',
        orderId: 'ord-1',
        price: 0.665,
        size: 5,
        fee: 0.015,
      }),
    ]);

    // Cryptographically verify Ed25519 signature on call 3 (sorted canonical query: limit=25&marketId=mkt-1&status=OPEN).
    const orderCall = calls[3]!;
    const orderUrl = new URL(orderCall.url);
    expect(orderUrl.search).toBe('?limit=25&marketId=mkt-1&status=OPEN');
    const canonicalOrder = [
      'NOVIG-V3',
      String(CLOCK_MS),
      'GET',
      '/v3/orders',
      'limit=25&marketId=mkt-1&status=OPEN',
      EMPTY_SHA256,
    ].join('\n');
    expect(
      verify(
        null,
        Buffer.from(canonicalOrder),
        ed.publicKey,
        Buffer.from(orderCall.headers.get('Novig-Signature')!, 'base64'),
      ),
    ).toBe(true);

    // Cryptographically verify P-256 DER signature on transient subaccount balance call 1.
    const subCall = calls[1]!;
    const canonicalSub = [
      'NOVIG-V3',
      String(CLOCK_MS),
      'GET',
      `/v3/account/subaccounts/${SUB_KEY}/balance`,
      '',
      EMPTY_SHA256,
    ].join('\n');
    expect(
      verify(
        'sha256',
        Buffer.from(canonicalSub),
        p256.publicKey,
        Buffer.from(subCall.headers.get('Novig-Signature')!, 'base64'),
      ),
    ).toBe(true);
    expect(calls.every((c) => c.redirect === 'error')).toBe(true);
  });

  it('fails closed on missing credentials, bad inputs, malformed payloads, and HTTP errors', async () => {
    const ed = await ed25519KeyPair();
    const { fn } = recordingFetch((call) => {
      const path = new URL(call.url).pathname;
      if (path === '/v3/account/balance') return json({ balance: '-1.00000' });
      if (path === '/v3/orders')
        return json([
          { orderId: 'o1', outcomeId: 'x', price: '0.5', originalQty: 2, remaining: 5 },
        ]);
      if (path === '/v3/portfolio/positions') return json({ message: 'unauthorized' }, 401);
      return json('not-an-array');
    });

    const unconfigured = new NovigAccountClient({ baseUrl: API, fetchImpl: fn });
    await expect(unconfigured.fetchBalances()).rejects.toMatchObject({
      code: 'VENUE_CREDENTIALS_REQUIRED',
    });

    const client = new NovigAccountClient({
      baseUrl: API,
      fetchImpl: fn,
      clock: () => CLOCK_MS,
      credentials: { keyId: KEY_ID, privateKey: ed.privateKey },
    });

    await expect(client.fetchBalances({ subaccountKeyId: 'bad-uuid' })).rejects.toBeInstanceOf(
      PredictefyError,
    );
    await expect(client.fetchOpenOrders({ limit: 1001 })).rejects.toBeInstanceOf(PredictefyError);
    await expect(client.fetchBalances()).rejects.toBeInstanceOf(NetworkError);
    await expect(client.fetchOpenOrders()).rejects.toBeInstanceOf(NetworkError);
    await expect(client.fetchPositions()).rejects.toMatchObject({ status: 401 });
    await expect(client.fetchFills()).rejects.toBeInstanceOf(NetworkError);
  });
});

describe('Wave 2 OpinionAccountClient parity', () => {
  const API_KEY = 'opinion-test-api-key';
  const WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const WALLET_LOWER = WALLET.toLowerCase();

  it('reads balances, paginated positions, and fills with apikey header and strict normalization', async () => {
    const { fn, calls } = recordingFetch((call) => {
      const url = new URL(call.url);
      if (url.pathname === '/openapi/user/balance') {
        return json({
          errno: 0,
          errmsg: '',
          result: {
            walletAddress: WALLET,
            balances: [
              {
                quoteToken: BSC_USDT_ADDRESS,
                availableBalance: '95.5',
                frozenBalance: '4.5',
                totalBalance: '100',
              },
            ],
          },
        });
      }
      if (url.pathname === `/openapi/positions/user/${WALLET}`) {
        const page = Number(url.searchParams.get('page'));
        if (page === 1) {
          return json({
            code: 0,
            msg: 'ok',
            result: {
              total: 2,
              list: [
                {
                  positionId: 'pos-1',
                  marketId: 42,
                  tokenId: '1001',
                  outcome: 'Yes',
                  sharesOwned: '12.5',
                  avgEntryPrice: '0.45',
                  markPrice: '0.52',
                  unrealizedPnl: '0.875',
                },
              ],
            },
          });
        }
        return json({
          code: 0,
          msg: 'ok',
          result: {
            total: 2,
            list: [
              {
                positionId: 'pos-2',
                marketId: 43,
                tokenId: '1002',
                outcome: 'No',
                sharesOwned: '5',
                avgEntryPrice: '0.30',
              },
            ],
          },
        });
      }
      if (url.pathname === `/openapi/trade/user/${WALLET}`) {
        return json({
          errno: 0,
          errmsg: '',
          result: {
            total: 1,
            list: [
              {
                tradeId: 'tr-1',
                txHash: '0xabc123',
                marketId: 42,
                tokenId: '1001',
                side: 'Buy',
                price: '0.45',
                shares: '12.5',
                fee: '0.02',
                createdAt: 1_755_000_000,
              },
            ],
          },
        });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      clock: () => CLOCK_MS,
      venueCredentials: { opinion: { apiKey: API_KEY } },
    });

    const balances = await accounts.opinion.fetchBalances(WALLET_LOWER);
    const positions = await accounts.opinion.fetchPositions(WALLET_LOWER, { limit: 1 });
    const fills = await accounts.opinion.fetchFills(WALLET_LOWER);

    expect(balances).toEqual([
      expect.objectContaining({
        venue: 'opinion',
        accountId: WALLET,
        currency: 'USDT',
        kind: 'collateral',
        total: 100,
        available: 95.5,
        locked: 4.5,
      }),
    ]);
    expect(positions).toHaveLength(2);
    expect(positions[0]).toMatchObject({
      venue: 'opinion',
      accountId: WALLET,
      marketId: '42',
      canonicalMarketId: 'opinion:42',
      side: 'yes',
      size: 12.5,
      avgEntryPrice: 0.45,
      markPrice: 0.52,
      unrealizedPnl: 0.875,
    });
    expect(fills).toEqual([
      expect.objectContaining({
        venue: 'opinion',
        accountId: WALLET,
        fillId: 'tr-1',
        marketId: '42',
        side: 'buy',
        price: 0.45,
        size: 12.5,
        fee: 0.02,
        txHash: '0xabc123',
      }),
    ]);
    expect(calls.every((c) => c.headers.get('apikey') === API_KEY && c.redirect === 'error')).toBe(
      true,
    );
  });

  it('fails closed on invalid addresses, invalid limits, envelope errno, and HTTP errors', async () => {
    const { fn } = recordingFetch((call) => {
      const path = new URL(call.url).pathname;
      if (path === '/openapi/user/balance') return json({ errno: 4001, errmsg: 'invalid key' });
      if (path.startsWith('/openapi/positions/'))
        return json({ code: 0, result: { total: 1, list: [null] } });
      return json({ errmsg: 'server error' }, 502);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { opinion: { apiKey: API_KEY } },
    });

    await expect(accounts.opinion.fetchPositions('0x123')).rejects.toBeInstanceOf(ValidationError);
    await expect(accounts.opinion.fetchFills(WALLET, { limit: 25 })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(accounts.opinion.fetchBalances()).rejects.toBeInstanceOf(NetworkError);
    await expect(accounts.opinion.fetchPositions(WALLET)).rejects.toBeInstanceOf(NetworkError);
    await expect(accounts.opinion.fetchFills(WALLET)).rejects.toMatchObject({ status: 502 });
  });

  it('respects second-argument per-call apiKey when fetchBalances receives an options object first', async () => {
    const OVERRIDE_KEY = 'opinion-override-key-2';
    const { fn, calls } = recordingFetch(() =>
      json({
        code: 0,
        msg: 'ok',
        result: {
          walletAddress: WALLET,
          balances: [
            {
              quoteToken: BSC_USDT_ADDRESS,
              availableBalance: '50',
              frozenBalance: '0',
              totalBalance: '50',
            },
          ],
        },
      }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      clock: () => CLOCK_MS,
      venueCredentials: { opinion: { apiKey: API_KEY } },
    });

    await accounts.opinion.fetchBalances({ chainId: 56 }, { apiKey: OVERRIDE_KEY });
    await accounts.opinion.fetchBalances({ chainId: 56 });

    expect(calls[0]!.headers.get('apikey')).toBe(OVERRIDE_KEY);
    expect(new URL(calls[0]!.url).searchParams.get('chainId')).toBe('56');
    expect(calls[1]!.headers.get('apikey')).toBe(API_KEY);
  });
});

describe('Wave 2 MyriadAccountClient parity', () => {
  const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const TRADER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
  const API = 'https://myriad.example.test';
  const RPC = 'https://bsc-rpc.example.test';
  const API_KEY = 'myriad-key-1';
  const API_SECRET = 'myriad-secret-1';
  const coder = AbiCoder.defaultAbiCoder();
  const erc20 = new Interface([
    'function balanceOf(address) view returns (uint256)',
    'function decimals() view returns (uint8)',
  ]);
  const manager = new Interface(['function getMarketCollateral(uint256) view returns (address)']);

  it('reads BSC USDT + USD1 balances, OB openOrders, positions, fills, and order detail with HMAC auth', async () => {
    const rawOrder = buildMyriadOrder({
      trader: TRADER,
      marketId: 42,
      outcomeId: 1,
      side: 'sell',
      amount: 1.25,
      amountDecimals: 18,
      price: 0.57,
      nonce: '7',
    });
    const signed = await signMyriadOrder(PRIVATE_KEY, rawOrder);

    const { fn, calls } = recordingFetch((call) => {
      if (call.url === RPC) {
        const req = JSON.parse(call.body ?? '{}') as {
          id: number;
          method: string;
          params: unknown[];
        };
        if (req.method === 'eth_chainId') return json({ id: req.id, result: '0x38' });
        if (req.method === 'eth_call') {
          const target = req.params[0] as { to: string; data: string };
          if (target.data === erc20.encodeFunctionData('balanceOf', [TRADER])) {
            if (target.to.toLowerCase() === BSC_USDT_ADDRESS.toLowerCase()) {
              return json({ id: req.id, result: coder.encode(['uint256'], [150n * 10n ** 18n]) });
            }
            if (target.to.toLowerCase() === BSC_USD1_ADDRESS.toLowerCase()) {
              return json({ id: req.id, result: coder.encode(['uint256'], [425n * 10n ** 17n]) });
            }
          }
          if (target.data === manager.encodeFunctionData('getMarketCollateral', [42])) {
            return json({ id: req.id, result: coder.encode(['address'], [BSC_USD1_ADDRESS]) });
          }
          if (target.data === erc20.encodeFunctionData('decimals')) {
            return json({ id: req.id, result: coder.encode(['uint8'], [18]) });
          }
        }
      }
      const url = new URL(call.url);
      if (url.pathname === `/users/${TRADER}/portfolio`) {
        return json({
          data: [
            {
              marketId: 42,
              networkId: 56,
              tradingModel: 'ob',
              outcomeId: 1,
              shares: '5.5',
              avgPrice: '0.42',
              profit: '0.75',
              status: 'open',
            },
          ],
        });
      }
      if (url.pathname === '/orders') {
        return json({
          data: [
            {
              orderHash: signed.orderHash,
              status: 'open',
              networkId: 56,
              filledAmount: '250000000000000000',
              createdAt: '2026-12-30T11:00:00.000Z',
              token: { decimals: 18 },
              order: rawOrder,
            },
          ],
        });
      }
      if (url.pathname === `/orders/${signed.orderHash}`) {
        return json({
          orderHash: signed.orderHash,
          status: 'open',
          filledAmount: '250000000000000000',
          createdAt: '2026-12-30T11:00:00.000Z',
          order: rawOrder,
        });
      }
      if (url.pathname === `/users/${TRADER}/events`) {
        return json({
          data: [
            { action: 'claim', marketId: 42, networkId: 56, txId: '0xclaim' },
            {
              action: 'buy',
              marketId: 42,
              networkId: 56,
              tradingModel: 'ob',
              outcomeId: 0,
              shares: '3.25',
              price: '0.57',
              timestamp: 1_755_000_000,
              txId: '0xfill1',
            },
            {
              action: 'sell',
              marketId: 42,
              networkId: 56,
              tradingModel: 'ob',
              outcomeId: 0,
              shares: '1.0',
              price: '0.61',
              timestamp: 1_755_000_100,
              txId: '0xfill1',
            },
          ],
        });
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });

    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      myriadBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: {
        myriad: {
          privateKey: PRIVATE_KEY,
          apiKey: API_KEY,
          apiSecret: API_SECRET,
          rpcUrl: RPC,
        },
      },
    });

    const balances = await accounts.myriad.fetchBalances();
    const positions = await accounts.myriad.fetchPositions();
    const openOrders = await accounts.myriad.fetchOpenOrders('myriad:ob:56:42');
    const order = await accounts.myriad.fetchOrder(signed.orderHash);
    const fills = await accounts.myriad.fetchFills();

    expect(balances).toEqual([
      expect.objectContaining({
        venue: 'myriad',
        accountId: TRADER,
        currency: 'USDT',
        kind: 'collateral',
        total: 150,
        available: 150,
        locked: 0,
      }),
      expect.objectContaining({
        venue: 'myriad',
        accountId: TRADER,
        currency: 'USD1',
        kind: 'collateral',
        total: 42.5,
        available: 42.5,
        locked: 0,
      }),
    ]);
    expect(positions).toEqual([
      expect.objectContaining({
        venue: 'myriad',
        accountId: TRADER,
        marketId: 'ob:56:42',
        canonicalMarketId: 'myriad:ob:56:42',
        outcomeId: '1',
        size: 5.5,
        avgEntryPrice: 0.42,
        unrealizedPnl: 0.75,
        status: 'open',
      }),
    ]);
    expect(openOrders).toEqual([
      expect.objectContaining({
        venue: 'myriad',
        accountId: TRADER,
        orderId: signed.orderHash,
        marketId: 'ob:56:42',
        canonicalMarketId: 'myriad:ob:56:42',
        side: 'sell',
        limitPrice: 0.57,
        originalSize: 1.25,
        filledSize: 0.25,
        remainingSize: 1,
        status: 'open',
      }),
    ]);
    expect(order).toMatchObject({
      id: signed.orderHash,
      amount: 1.25,
      filled: 0.25,
      remaining: 1,
      price: 0.57,
      status: 'open',
      chain: 'bsc',
    });
    expect(fills).toHaveLength(2);
    expect(fills[0]!.fillId).toBe('0xfill1');
    expect(fills[1]!.fillId).toMatch(/^0xfill1:[A-Za-z0-9_-]{22}:2$/);
    expect(fills[1]!.fillId).not.toBe(fills[0]!.fillId);

    // Verify exact Myriad HMAC signature on GET /orders?....
    const orderListCall = calls.find((c) => c.url.startsWith(`${API}/orders?`))!;
    const pathWithQuery = `${new URL(orderListCall.url).pathname}${new URL(orderListCall.url).search}`;
    const expectedSig = createHmac('sha256', API_SECRET)
      .update(`${Math.floor(CLOCK_MS / 1_000)}.GET.${pathWithQuery}.`)
      .digest('hex');
    expect(orderListCall.headers.get('x-api-key')).toBe(API_KEY);
    expect(orderListCall.headers.get('x-api-signature')).toBe(expectedSig);
    expect(orderListCall.redirect).toBe('error');
  });

  it('fails closed on wrong chainId, overfilled orders, trader mismatch, and retired bare apiKey', async () => {
    const { fn } = recordingFetch((call) => {
      if (call.url === RPC) {
        const req = JSON.parse(call.body ?? '{}') as { id: number; method: string };
        return json({ id: req.id, result: '0x1' });
      }
      const url = new URL(call.url);
      if (url.pathname === '/orders') {
        return json({
          data: [
            {
              orderHash: `0x${'11'.repeat(32)}`,
              status: 'open',
              networkId: 56,
              filledAmount: '2000000000000000000',
              order: {
                trader: TRADER,
                marketId: '42',
                outcomeId: 0,
                side: 0,
                amount: '1000000000000000000',
                price: '500000000000000000',
              },
            },
          ],
        });
      }
      return json({ data: [null] });
    });

    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      myriadBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: { myriad: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
    });

    await expect(accounts.myriad.fetchBalances()).rejects.toBeInstanceOf(ValidationError);
    await expect(accounts.myriad.fetchOpenOrders('invalid-market')).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(accounts.myriad.fetchOpenOrders()).rejects.toBeInstanceOf(NetworkError);
    await expect(accounts.myriad.fetchPositions()).rejects.toBeInstanceOf(NetworkError);

    const badAuth = createVenueAccountsClient({
      fetchImpl: fn,
      myriadBaseUrl: API,
      venueCredentials: { myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY } },
    });
    await expect(badAuth.myriad.fetchPositions()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('preserves Myriad transaction occurrence counters and deduplicates overlapping pages at limit 1', async () => {
    const buyEvent = {
      action: 'buy',
      marketId: 42,
      networkId: 56,
      tradingModel: 'ob',
      outcomeId: 0,
      shares: '3.25',
      price: '0.57',
      timestamp: 1_755_000_000,
      txId: '0xfill1',
    };
    const sellEvent = {
      action: 'sell',
      marketId: 42,
      networkId: 56,
      tradingModel: 'ob',
      outcomeId: 0,
      shares: '1.0',
      price: '0.61',
      timestamp: 1_755_000_100,
      txId: '0xfill1',
    };

    // Case 1: explicit page-by-page pagination with limit: 1 across two fills sharing 0xfill1.
    const { fn: explicitFn } = recordingFetch((call) => {
      const page = new URL(call.url).searchParams.get('page');
      if (page === '1') return json({ data: [buyEvent], pagination: { total: 2, hasNext: true } });
      if (page === '2') {
        return json({ data: [sellEvent], pagination: { total: 2, hasNext: false } });
      }
      throw new Error(`unexpected page ${page}`);
    });
    const explicitClient = createVenueAccountsClient({
      fetchImpl: explicitFn,
      myriadBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: {
        myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY, apiSecret: API_SECRET, rpcUrl: RPC },
      },
    });
    const page1 = await explicitClient.myriad.fetchFills(undefined, { page: 1, limit: 1 });
    const page2 = await explicitClient.myriad.fetchFills(undefined, { page: 2, limit: 1 });
    expect(page1).toHaveLength(1);
    expect(page2).toHaveLength(1);
    expect(page1[0]!.fillId).toBe('0xfill1');
    expect(page2[0]!.fillId).toMatch(/^0xfill1:[A-Za-z0-9_-]{22}:2$/);
    expect(page2[0]!.fillId).not.toBe(page1[0]!.fillId);

    // Case 2: auto-pagination with limit: 1 where a new event shifts page 2 to repeat page 1.
    const { fn: overlapFn } = recordingFetch((call) => {
      const page = new URL(call.url).searchParams.get('page');
      if (page === '1') return json({ data: [buyEvent], pagination: { total: 2, hasNext: true } });
      if (page === '2') return json({ data: [buyEvent], pagination: { total: 3, hasNext: true } });
      if (page === '3') {
        return json({ data: [sellEvent], pagination: { total: 3, hasNext: false } });
      }
      throw new Error(`unexpected page ${page}`);
    });
    const overlapClient = createVenueAccountsClient({
      fetchImpl: overlapFn,
      myriadBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: {
        myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY, apiSecret: API_SECRET, rpcUrl: RPC },
      },
    });
    const merged = await overlapClient.myriad.fetchFills(undefined, { limit: 1 });
    expect(merged).toHaveLength(2);
    expect(merged[0]!.side).toBe('buy');
    expect(merged[1]!.side).toBe('sell');
    expect(merged[0]!.fillId).toBe('0xfill1');
    expect(merged[1]!.fillId).toMatch(/^0xfill1:[A-Za-z0-9_-]{22}:2$/);
    expect(merged[1]!.fillId).not.toBe(merged[0]!.fillId);
  });

  it('assigns identical Myriad fill IDs when explicit pages are retried', async () => {
    const event = (action: 'buy' | 'sell', txId = '0xfill1') => ({
      action,
      marketId: 42,
      networkId: 56,
      tradingModel: 'ob',
      outcomeId: 0,
      shares: '1.0',
      price: '0.57',
      timestamp: action === 'buy' ? 1_755_000_000 : 1_755_000_100,
      txId,
    });
    const walk = async (pages: number[], growBeforeRead = Number.POSITIVE_INFINITY) => {
      const events = [event('buy'), event('sell')];
      let reads = 0;
      const { fn } = recordingFetch((call) => {
        const page = Number(new URL(call.url).searchParams.get('page'));
        // A new event at the head shifts every later page by one.
        if (reads === growBeforeRead) events.unshift(event('buy', '0xnew'));
        reads += 1;
        return json({
          data: events.slice(page - 1, page),
          pagination: { total: events.length, hasNext: page < events.length },
        });
      });
      const client = createVenueAccountsClient({
        fetchImpl: fn,
        myriadBaseUrl: API,
        clock: () => CLOCK_MS,
        venueCredentials: {
          myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY, apiSecret: API_SECRET, rpcUrl: RPC },
        },
      });
      const ids: (string | null)[][] = [];
      for (const page of pages) {
        const fills = await client.myriad.fetchFills(undefined, { page, limit: 1 });
        ids.push(fills.map((fill) => fill.fillId));
      }
      return ids;
    };

    const [first, second, retried] = await walk([1, 2, 2]);
    expect(first).toEqual(['0xfill1']);
    expect(second).toEqual([expect.stringMatching(/^0xfill1:[A-Za-z0-9_-]{22}:2$/)]);
    expect(retried).toEqual(second);
    expect(await walk([1, 2, 1, 2])).toEqual([first, second, first, second]);

    // A cold page keeps its page namespace on direct retry, then adopts page 1's overlap cursor
    // once page 1 is walked so shifted rows are never double-counted.
    const [cold, coldRetry, afterColdPage1, afterColdPage2] = await walk([2, 2, 1, 2]);
    expect(cold).toEqual([expect.stringMatching(/^0xfill1:[A-Za-z0-9_-]{22}:p2:1$/)]);
    expect(coldRetry).toEqual(cold);
    expect(afterColdPage1).toEqual(first);
    expect(afterColdPage2).toEqual(second);

    // Cold page 2 followed by page 1 and a shifted page 2 detects overlap and does not double-count.
    const [shiftedCold, shiftedPage1, shiftedPage2] = await walk([2, 1, 2], 2);
    expect(shiftedCold).toEqual([expect.stringMatching(/^0xfill1:[A-Za-z0-9_-]{22}:p2:1$/)]);
    expect(shiftedPage1).toEqual(first);
    expect(shiftedPage2).toEqual([]);

    // A restarted walk uses the new page 1, so the shifted fills are neither dropped nor renamed.
    expect(await walk([1, 2, 1, 2, 3], 2)).toEqual([first, second, ['0xnew'], first, second]);
  });

  it('rejects overfilled or malformed filledAmount on fetchOrder', async () => {
    const rawOrder = buildMyriadOrder({
      trader: TRADER,
      marketId: 42,
      outcomeId: 1,
      side: 'sell',
      amount: 1.25,
      amountDecimals: 18,
      price: 0.57,
      nonce: '9',
    });
    const signed = await signMyriadOrder(PRIVATE_KEY, rawOrder);
    const { fn } = recordingFetch(() =>
      json({
        orderHash: signed.orderHash,
        status: 'open',
        filledAmount: '2000000000000000000',
        token: { decimals: 18 },
        order: rawOrder,
      }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      myriadBaseUrl: API,
      clock: () => CLOCK_MS,
      venueCredentials: {
        myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY, apiSecret: API_SECRET, rpcUrl: RPC },
      },
    });
    await expect(accounts.myriad.fetchOrder(signed.orderHash)).rejects.toBeInstanceOf(NetworkError);
  });

  it('rejects adversarial boundary inputs in ob-order-reads evaluators', async () => {
    const sparse: unknown[] = [];
    sparse[2] = '1';
    expect(() => parseObOrderUint('OB', null, 'filledAmount')).toThrow(NetworkError);
    expect(() => parseObOrderUint('OB', sparse, 'filledAmount')).toThrow(NetworkError);
    expect(() => parseObOrderUint('OB', 1e309, 'filledAmount')).toThrow(NetworkError);
    expect(() => parseObUintString('OB', Number.POSITIVE_INFINITY, 'marketId')).toThrow(
      ValidationError,
    );
    expect(() => parseObStoredRawOrder('OB', null as never)).toThrow(ValidationError);
    expect(() => parseObStoredRawOrder('OB', sparse as never)).toThrow(ValidationError);
    expect(() =>
      resolveObOrderQuantities({
        exchange: 'OB',
        amountBig: 100n,
        status: 'open',
        parsedFilled: 60n,
        parsedRemaining: 50n,
      }),
    ).toThrow(NetworkError);
    await expect(
      loadObStoredOrder({
        venue: 'ob',
        exchange: 'OB',
        chainId: 56,
        orderId: '   ',
        orderHashLower: '',
        fetchOrderEnvelope: async () => ({}),
        hashOrder: () => '0x0',
        resolveMarketDecimals: async () => 18,
        clock: () => CLOCK_MS,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
