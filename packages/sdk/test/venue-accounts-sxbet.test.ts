// venue-accounts-sxbet.test.ts — venue-truth REST shapes and local safety guards.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NotSupportedError } from '../src/errors.js';
import {
  SxbetAccountClient,
  SxbetKycRequiredError,
  type SxbetCancelResult,
  type SxbetPendingFill,
} from '../src/venue-accounts/sxbet.js';
import {
  SXBET_DEPRECATED_EXPIRY,
  hashSxbetOrder,
  type SxbetRawOrder,
} from '../src/venue-accounts/sxbet-signing.js';
import type { SxbetCreateOrderParams } from '../src/venue-accounts/types.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const MAKER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const API = 'https://sxbet.example.test';
const TORONTO_API = 'https://api.toronto.sx.bet';
const CLOCK = 1_735_689_000_000;
const API_EXPIRY = 1_735_689_600;
const MARKET_HASH = '0x0eeace4a9bbf6235bc59695258a419ed3a05a2c8e3b6a58fb71a0d9e6b031c2b';
const SECOND_MARKET = `0x${'22'.repeat(32)}`;
const ORDER_HASH = `0x${'33'.repeat(32)}`;
const FILL_HASH = `0x${'44'.repeat(32)}`;
const USDC = '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
const TESTNET_USDC = '0x1BC6326EA6aF2aB8E4b6Bc83418044B1923b2956';
const EXECUTOR = '0x52adf738AAD93c31f798a30b2C74D658e1E9a562';
const FILL_HASHER = '0x845a2Da2D70fEDe8474b1C8518200798c60aC364';

const LIMIT: SxbetCreateOrderParams = {
  marketId: `sxbet:${MARKET_HASH}`,
  outcomeId: `${MARKET_HASH}#0`,
  side: 'buy',
  type: 'limit',
  amount: 10,
  price: 0.525,
  salt: '850000000000',
  apiExpiry: API_EXPIRY,
};
const MARKET: SxbetCreateOrderParams = {
  ...LIMIT,
  type: 'market',
  amount: 1,
  // The caller owns this worst-acceptable taker floor.
  price: 0.525,
  slippage: 5,
  salt: '850000000001',
};

interface CapturedCall {
  baseUrl: string;
  url: string;
  method: string;
  headers: Headers;
  body?: string;
  redirect?: RequestInit['redirect'];
}

const allCalls: CapturedCall[] = [];

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function metadata(overrides: Record<string, unknown> = {}) {
  return {
    status: 'success',
    data: {
      executorAddress: EXECUTOR,
      EIP712FillHasher: FILL_HASHER,
      domainVersion: '6.0',
      oddsLadderStepSize: 125,
      makerOrderMinimums: { [USDC]: '10000000' },
      takerMinimums: { [USDC]: '1000000' },
      addresses: { '4162': { USDC } },
      ...overrides,
    },
  };
}

function capture(
  handler: (call: CapturedCall) => Response | Promise<Response>,
  opts: { baseUrl?: string; apiKey?: string } = {},
) {
  const baseUrl = opts.baseUrl ?? API;
  const calls: CapturedCall[] = [];
  const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
    const call = {
      baseUrl,
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
      redirect: init?.redirect,
    };
    calls.push(call);
    allCalls.push(call);
    return handler(call);
  });
  const client = new SxbetAccountClient({
    credentials: { privateKey: PRIVATE_KEY, ...(opts.apiKey ? { apiKey: opts.apiKey } : {}) },
    fetchImpl,
    baseUrl,
    clock: () => CLOCK,
  });
  return { calls, client };
}

function signedOrder(call: CapturedCall): SxbetRawOrder & { signature: string } {
  const body = JSON.parse(call.body ?? '{}') as {
    orders?: Array<SxbetRawOrder & { signature: string }>;
  };
  const order = body.orders?.[0];
  if (!order) throw new Error('expected one signed SX Bet order');
  return order;
}

function localOrderHash(order: SxbetRawOrder & { signature: string }): string {
  const { signature: _signature, ...raw } = order;
  return hashSxbetOrder(raw);
}

function successHandler(call: CapturedCall): Response {
  if (call.url === `${API}/metadata`) return json(metadata());
  if (call.url === `${API}/orders/new` && call.method === 'POST') {
    const orderHash = localOrderHash(signedOrder(call));
    return json({
      status: 'success',
      data: { orders: [orderHash], statuses: { [orderHash]: 'OK' }, inserted: 1 },
    });
  }
  throw new Error(`unexpected request: ${call.method} ${call.url}`);
}

async function primeMetadata(client: SxbetAccountClient, calls: CapturedCall[]): Promise<void> {
  await client.createOrder(LIMIT);
  calls.length = 0;
}

function bodySignatures(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(bodySignatures);
  return Object.entries(value).flatMap(([key, child]) =>
    (key === 'signature' || key === 'takerSig') && typeof child === 'string'
      ? [child]
      : bodySignatures(child),
  );
}

describe('SX Bet venue-direct trading', () => {
  const originalSxbetApiVersion = process.env.SXBET_API_VERSION;
  beforeEach(() => {
    // Every case below exercises the retained V2 REST and signing contracts.
    process.env.SXBET_API_VERSION = 'v2';
  });
  afterEach(() => {
    if (originalSxbetApiVersion === undefined) delete process.env.SXBET_API_VERSION;
    else process.env.SXBET_API_VERSION = originalSxbetApiVersion;
  });

  it.each([{ side: null }, { type: 'MARKET' }])(
    'rejects ambiguous order direction or duration (%j)',
    async (override) => {
      const { calls, client } = capture(successHandler);
      await expect(
        client.createOrder({ ...LIMIT, ...override } as SxbetCreateOrderParams),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(calls).toHaveLength(0);
    },
  );

  it('signs a sell limit as a complementary bid on the opposite outcome', async () => {
    const { calls, client } = capture(successHandler);
    const order = await client.createOrder({ ...LIMIT, side: 'sell', price: 0.7 });
    expect(signedOrder(calls[1]!)).toMatchObject({
      isMakerBettingOutcomeOne: false,
      percentageOdds: '30000000000000000000',
    });
    expect(order).toMatchObject({ side: 'sell', outcomeId: LIMIT.outcomeId, price: 0.7 });
  });

  it('posts maker limits with metadata values, fixed expiry, hash verification, and one cached GET', async () => {
    const { calls, client } = capture(successHandler, { apiKey: 'heartbeat-only-key' });

    const first = await client.createOrder(LIMIT);
    const second = await client.createOrder({
      ...LIMIT,
      marketId: SECOND_MARKET,
      outcomeId: `${SECOND_MARKET}#1`,
      salt: '850000000002',
    });

    expect(first).toMatchObject({
      id: expect.stringMatching(/^0x[0-9a-f]{64}$/i),
      marketId: LIMIT.marketId,
      outcomeId: LIMIT.outcomeId,
      side: 'buy',
      type: 'limit',
      price: 0.525,
      amount: 10,
      status: 'open',
      filled: 0,
      remaining: 10,
      timestamp: CLOCK,
      txHash: null,
      chain: 'sx-network',
    });
    expect(second.status).toBe('open');
    expect(calls.filter((call) => call.url === `${API}/metadata`)).toHaveLength(1);

    const posts = calls.filter((call) => call.url === `${API}/orders/new`);
    expect(posts).toHaveLength(2);
    for (const post of posts) {
      const order = signedOrder(post);
      expect(order).toMatchObject({
        maker: MAKER,
        baseToken: USDC,
        expiry: SXBET_DEPRECATED_EXPIRY,
        apiExpiry: API_EXPIRY,
        executor: EXECUTOR,
      });
      // createOrder is singular, so a post cannot mix tokens or exceed venue batch limits.
      expect(JSON.parse(post.body ?? '{}').orders).toHaveLength(1);
      expect(order.signature).toEqual(expect.stringMatching(/^0x[0-9a-f]{130}$/i));
      expect(post.headers.get('x-api-key')).toBeNull();
    }
  });

  it('asserts the base-URL-selected chain exists in metadata before signing', async () => {
    const { calls, client } = capture((call) => {
      if (call.url === `${API}/metadata`) {
        return json(
          metadata({
            addresses: { '79479957': { USDC: TESTNET_USDC } },
            makerOrderMinimums: { [TESTNET_USDC]: '5000000' },
            takerMinimums: { [TESTNET_USDC]: '1000000' },
          }),
        );
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    await expect(client.createOrder(LIMIT)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API}/metadata`);
  });

  it('selects Toronto chain metadata when configured with the Toronto API origin', async () => {
    const { calls, client } = capture(
      (call) => {
        if (call.url === `${TORONTO_API}/metadata`) {
          return json(
            metadata({
              executorAddress: '0x1111111111111111111111111111111111111111',
              EIP712FillHasher: '0x2222222222222222222222222222222222222222',
              addresses: { '79479957': { USDC: TESTNET_USDC } },
              makerOrderMinimums: { [TESTNET_USDC]: '5000000' },
              takerMinimums: { [TESTNET_USDC]: '1000000' },
            }),
          );
        }
        if (call.url === `${TORONTO_API}/orders/new`) {
          const orderHash = localOrderHash(signedOrder(call));
          return json({
            status: 'success',
            data: { orders: [orderHash], statuses: { [orderHash]: 'OK' }, inserted: 1 },
          });
        }
        throw new Error(`unexpected request: ${call.method} ${call.url}`);
      },
      { baseUrl: TORONTO_API },
    );

    await expect(client.createOrder({ ...LIMIT, amount: 5 })).resolves.toMatchObject({
      status: 'open',
    });
    expect(signedOrder(calls[1]!).baseToken).toBe(TESTNET_USDC);
  });

  it('refuses redirects on the metadata read and the signed order submission', async () => {
    const { calls, client } = capture(successHandler);

    await client.createOrder(LIMIT);

    expect(calls.map((call) => call.url)).toEqual([`${API}/metadata`, `${API}/orders/new`]);
    expect(calls.map((call) => call.redirect)).toEqual(['error', 'error']);
  });

  it('fails an off-ladder maker price from cached metadata before any network call', async () => {
    const { calls, client } = capture(successHandler);
    await primeMetadata(client, calls);

    await expect(client.createOrder({ ...LIMIT, price: 0.502 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(calls).toHaveLength(0);
  });

  it('rejects a maker below the per-token metadata minimum before signing', async () => {
    const { calls, client } = capture(successHandler);
    await primeMetadata(client, calls);

    await expect(client.createOrder({ ...LIMIT, amount: 5 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(calls).toHaveLength(0);
  });

  it('rejects a taker below the per-token metadata minimum before signing', async () => {
    const { calls, client } = capture(successHandler);
    await primeMetadata(client, calls);

    await expect(client.createOrder({ ...MARKET, amount: 0.5 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(calls).toHaveLength(0);
  });

  it('maps a non-OK per-order status even when the HTTP response succeeded', async () => {
    const { client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (call.url === `${API}/orders/new`) {
        const orderHash = localOrderHash(signedOrder(call));
        return json({
          status: 'success',
          data: {
            orders: [orderHash],
            statuses: { [orderHash]: 'INSUFFICIENT_BALANCE' },
            inserted: 0,
          },
        });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    await expect(client.createOrder(LIMIT)).rejects.toMatchObject({
      code: 'INSUFFICIENT_BALANCE',
      exchange: 'SX Bet',
    });
  });

  it('rejects a JavaScript batch spanning more than three markets before any network call', async () => {
    const { calls, client } = capture(successHandler);
    const batch = Array.from({ length: 4 }, (_, index) => {
      const marketHash = `0x${String(index + 1).padStart(64, '0')}`;
      return {
        ...LIMIT,
        marketId: marketHash,
        outcomeId: `${marketHash}#0`,
        salt: String(index + 1),
      };
    });

    await expect(
      client.createOrder(batch as unknown as SxbetCreateOrderParams),
    ).rejects.toMatchObject({ code: 'TOO_MANY_DIFFERENT_MARKETS' });
    expect(calls).toHaveLength(0);
  });

  it("takes the book with the caller's own floor and returns an honestly pending fill", async () => {
    const { calls, client } = capture(
      (call) => {
        if (call.url === `${API}/metadata`) return json(metadata());
        if (call.url === `${API}/orders/fill/v2`) {
          return json({
            status: 'success',
            data: {
              fillHash: FILL_HASH,
              isPartialFill: false,
              totalFilled: '1000000',
              averageOdds: '48000000000000000000',
            },
          });
        }
        throw new Error(`unexpected request: ${call.method} ${call.url}`);
      },
      { apiKey: 'heartbeat-only-key' },
    );

    const result = (await client.createOrder(MARKET)) as SxbetPendingFill;

    expect(result).toMatchObject({
      id: FILL_HASH,
      type: 'market',
      status: 'pending',
      tradeStatus: 'PENDING',
      filled: 0,
      remaining: 1,
      isPartialFill: false,
      totalFilled: '1000000',
      averageOdds: '48000000000000000000',
    });
    const fill = calls.find((call) => call.url === `${API}/orders/fill/v2`)!;
    expect(JSON.parse(fill.body ?? '{}')).toMatchObject({
      market: MARKET_HASH,
      baseToken: USDC,
      isTakerBettingOutcomeOne: true,
      stakeWei: '1000000',
      desiredOdds: '52500000000000000000',
      oddsSlippage: 5,
      fillSalt: MARKET.salt,
      taker: MAKER,
      takerSig: expect.stringMatching(/^0x[0-9a-f]{130}$/i),
    });
    expect(fill.headers.get('x-api-key')).toBeNull();
  });

  it('preserves the sell price while signing complementary V2 taker odds', async () => {
    const { calls, client } = capture((call) =>
      call.url.endsWith('/metadata')
        ? json(metadata())
        : json({
            status: 'success',
            data: {
              fillHash: FILL_HASH,
              isPartialFill: false,
              totalFilled: '1000000',
              averageOdds: '30000000000000000000',
            },
          }),
    );
    const order = await client.createOrder({ ...MARKET, side: 'sell', price: 0.7 });
    expect(JSON.parse(calls[1]!.body!)).toMatchObject({
      isTakerBettingOutcomeOne: false,
      desiredOdds: '30000000000000000000',
    });
    expect(order.price).toBe(0.7);
  });

  it("maps the caller's 0.79 taker floor exactly to desiredOdds", async () => {
    const { calls, client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (call.url === `${API}/orders/fill/v2`) {
        return json({
          status: 'success',
          data: {
            fillHash: FILL_HASH,
            isPartialFill: false,
            totalFilled: '1000000',
            averageOdds: '79000000000000000000',
          },
        });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    await client.createOrder({ ...MARKET, price: 0.79 });

    const fill = calls.find((call) => call.url === `${API}/orders/fill/v2`)!;
    const body = JSON.parse(fill.body ?? '{}') as Record<string, unknown>;
    expect(body.desiredOdds).toBe('79000000000000000000');
  });

  it('does not ladder-constrain a taker floor and validates weighted-average slippage locally', async () => {
    const { calls, client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (call.url === `${API}/orders/fill/v2`) {
        return json({
          status: 'success',
          data: {
            fillHash: FILL_HASH,
            isPartialFill: true,
            totalFilled: '500000',
            averageOdds: '49800000000000000000',
          },
        });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    await client.createOrder({ ...MARKET, price: 0.501, slippage: 3 });
    const fill = calls.find((call) => call.url === `${API}/orders/fill/v2`)!;
    expect(JSON.parse(fill.body ?? '{}')).toMatchObject({
      desiredOdds: '50100000000000000000',
      oddsSlippage: 3,
    });

    calls.length = 0;
    await expect(client.createOrder({ ...MARKET, slippage: 1.5 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(calls).toHaveLength(0);
  });

  it('enforces the ten concurrent fill ceiling without issuing an eleventh request', async () => {
    const pending: Array<(response: Response) => void> = [];
    const { calls, client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (call.url === `${API}/orders/fill/v2`) {
        return new Promise<Response>((resolve) => pending.push(resolve));
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    const firstTen = Array.from({ length: 10 }, (_, index) =>
      client.createOrder({ ...MARKET, salt: String(9000 + index) }),
    );
    const callsBeforeRejection = calls.length;
    await expect(client.createOrder({ ...MARKET, salt: '9999' })).rejects.toMatchObject({
      code: 'META_TX_RATE_LIMIT_REACHED',
    });
    expect(calls).toHaveLength(callsBeforeRejection);

    for (let index = 0; index < 50 && pending.length < 10; index += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(pending).toHaveLength(10);
    for (const resolve of pending) {
      resolve(
        json({
          status: 'success',
          data: {
            fillHash: FILL_HASH,
            isPartialFill: false,
            totalFilled: '1000000',
            averageOdds: '47500000000000000000',
          },
        }),
      );
    }
    await Promise.all(firstTen);
  });

  it('surfaces INSUFFICIENT_KYC with wallet-registration guidance', async () => {
    const { client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (call.url === `${API}/orders/fill/v2`) {
        return json({ status: 'failure', errorCode: 'INSUFFICIENT_KYC' }, 400);
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    await expect(client.createOrder(MARKET)).rejects.toMatchObject({
      constructor: SxbetKycRequiredError,
      code: 'INSUFFICIENT_KYC',
      message: expect.stringMatching(/registered sx\.bet account/i),
    });
  });

  it('surfaces pending fills and notCancelled reasons instead of claiming cancellation settled', async () => {
    const { calls, client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (call.url === `${API}/orders/cancel/v2`) {
        return json({
          status: 'success',
          data: {
            cancelledCount: 1,
            orders: [
              {
                orderHash: ORDER_HASH,
                status: 'INACTIVE',
                pendingFillAmount: '0',
                pendingFills: [{ fillHash: FILL_HASH, pendingFillAmount: '1806995918' }],
              },
            ],
            notCancelled: [{ orderHash: `0x${'55'.repeat(32)}`, reason: 'already_pending_cancel' }],
          },
        });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    const result = (await client.cancelOrder(ORDER_HASH)) as SxbetCancelResult;

    expect(result).toMatchObject({
      cancelledCount: 1,
      settled: false,
      orders: [
        {
          orderHash: ORDER_HASH,
          settled: false,
          pendingFills: [{ fillHash: FILL_HASH, pendingFillAmount: '1806995918' }],
        },
      ],
      notCancelled: [{ orderHash: `0x${'55'.repeat(32)}`, reason: 'already_pending_cancel' }],
    });
    const cancel = calls.find((call) => call.url === `${API}/orders/cancel/v2`)!;
    const body = JSON.parse(cancel.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      orderHashes: [ORDER_HASH],
      maker: MAKER,
      timestamp: Math.floor(CLOCK / 1000),
      salt: expect.stringMatching(/^0x[0-9a-f]{64}$/i),
      signature: expect.stringMatching(/^0x[0-9a-f]{130}$/i),
    });
    expect(cancel.headers.get('x-api-key')).toBeNull();
  });

  it('signs and posts all three cancel variants to their endpoint-specific contracts', async () => {
    const { calls, client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (
        call.url === `${API}/orders/cancel/v2` ||
        call.url === `${API}/orders/cancel/event` ||
        call.url === `${API}/orders/cancel/all`
      ) {
        return json({
          status: 'success',
          data: {
            cancelledCount: 1,
            orders: [
              {
                orderHash: ORDER_HASH,
                status: 'INACTIVE',
                pendingFillAmount: '0',
                pendingFills: [],
              },
            ],
            notCancelled: [],
          },
        });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    await expect(client.cancelOrders([ORDER_HASH])).resolves.toMatchObject({ settled: true });
    await client.cancelOrdersByEvent('L1233231');
    await client.cancelAllOrders();

    const cancels = calls.filter((call) => call.url !== `${API}/metadata`);
    expect(cancels.map((call) => call.url)).toEqual([
      `${API}/orders/cancel/v2`,
      `${API}/orders/cancel/event`,
      `${API}/orders/cancel/all`,
    ]);
    expect(JSON.parse(cancels[0]?.body ?? '{}')).toMatchObject({ orderHashes: [ORDER_HASH] });
    expect(JSON.parse(cancels[1]?.body ?? '{}')).toMatchObject({ sportXeventId: 'L1233231' });
    expect(JSON.parse(cancels[2]?.body ?? '{}')).not.toHaveProperty('orderHashes');
    expect(cancels.every((call) => call.headers.get('x-api-key') === null)).toBe(true);
  });

  it('requires an API key only for heartbeat verbs', async () => {
    const missing = capture(() => {
      throw new Error('heartbeat without a key must not call fetch');
    });

    await expect(missing.client.armHeartbeat(30)).rejects.toMatchObject({
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: expect.stringMatching(/apiKey.*heartbeat/i),
    });
    await expect(missing.client.disarmHeartbeat()).rejects.toMatchObject({
      code: 'VENUE_CREDENTIALS_REQUIRED',
    });
    expect(missing.calls).toHaveLength(0);

    const keyed = capture(
      (call) => {
        if (call.url === `${API}/user/heartbeat` || call.url === `${API}/user/heartbeat/cancel`) {
          return json({ status: 'success', data: {} });
        }
        throw new Error(`unexpected request: ${call.method} ${call.url}`);
      },
      { apiKey: 'heartbeat-key' },
    );
    await keyed.client.armHeartbeat(30);
    await keyed.client.disarmHeartbeat();

    expect(JSON.parse(keyed.calls[0]?.body ?? '{}')).toEqual({ interval: 30 });
    expect(JSON.parse(keyed.calls[1]?.body ?? '{}')).toEqual({});
    expect(keyed.calls.every((call) => call.headers.get('x-api-key') === 'heartbeat-key')).toBe(
      true,
    );
  });

  it('rejects a venue orderHash that differs from the locally signed digest', async () => {
    const { client } = capture((call) => {
      if (call.url === `${API}/metadata`) return json(metadata());
      if (call.url === `${API}/orders/new`) {
        return json({
          status: 'success',
          data: { orders: [ORDER_HASH], statuses: { [ORDER_HASH]: 'OK' }, inserted: 1 },
        });
      }
      throw new Error(`unexpected request: ${call.method} ${call.url}`);
    });

    await expect(client.createOrder(LIMIT)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  const unsupportedCases: Array<
    [string, (client: SxbetAccountClient) => Promise<unknown>, string]
  > = [
    [
      'buildOrder',
      (client) => client.buildOrder(LIMIT),
      'createOrder signs and submits atomically in-process',
    ],
    [
      'submitOrder',
      (client) => client.submitOrder({}),
      'detached signed artifacts are intentionally not exposed',
    ],
    [
      'fetchOrder',
      (client) => client.fetchOrder(ORDER_HASH),
      'this client exposes venue-direct trading writes only',
    ],
    [
      'fetchOpenOrders',
      (client) => client.fetchOpenOrders(),
      'this client exposes venue-direct trading writes only',
    ],
    [
      'fetchClosedOrders',
      (client) => client.fetchClosedOrders(),
      'this client exposes venue-direct trading writes only',
    ],
    [
      'fetchAllOrders',
      (client) => client.fetchAllOrders(),
      'this client exposes venue-direct trading writes only',
    ],
    [
      'fetchMyTrades',
      (client) => client.fetchMyTrades(),
      'this client exposes venue-direct trading writes only',
    ],
    [
      'fetchPositions',
      (client) => client.fetchPositions(),
      'this client exposes venue-direct trading writes only',
    ],
    [
      'fetchBalance',
      (client) => client.fetchBalance(),
      'the venue REST contract does not expose spendable balance truth',
    ],
  ];

  it.each(unsupportedCases)(
    'throws NotSupportedError for %s with its specific reason',
    async (_verb, invoke, reason) => {
      const { calls, client } = capture(() => {
        throw new Error('unsupported verbs must not call fetch');
      });

      await expect(invoke(client)).rejects.toMatchObject({
        constructor: NotSupportedError,
        code: 'NOT_SUPPORTED',
        message: expect.stringContaining(reason),
      });
      expect(calls).toHaveLength(0);
    },
  );
});

afterAll(() => {
  expect(allCalls.length).toBeGreaterThan(0);
  expect(allCalls.every((call) => call.url.startsWith(call.baseUrl))).toBe(true);
  const signatures = allCalls.flatMap((call) =>
    call.body ? bodySignatures(JSON.parse(call.body)) : [],
  );
  expect(signatures.length).toBeGreaterThan(0);
  expect(signatures.every((signature) => /^0x[0-9a-f]{130}$/i.test(signature))).toBe(true);
  expect(JSON.stringify(allCalls)).not.toContain(PRIVATE_KEY);
});
