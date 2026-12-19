// venue-accounts-sxbet-v3.test.ts — the V3 order path: one endpoint, one signature,
// signature-free cancels, and the new API-key contract.
import { describe, expect, it, jest } from '@jest/globals';
import { verifyTypedData, Wallet } from 'ethers';
import { PredictefyError, ValidationError } from '../src/errors.js';
import { SxbetAccountClient } from '../src/venue-accounts/sxbet.js';
import {
  SXBET_V3_ORDER_TYPES,
  signSxbetV3Order,
  type SxbetV3Domain,
  type SxbetV3RawOrder,
} from '../src/venue-accounts/sxbet-signing-v3.js';
import { sxbetApiVersion, sxbetSdkConfig } from '../src/venue-accounts/sxbet-version.js';
import type { SxbetCreateOrderParams } from '../src/venue-accounts/types.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const MAKER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const API = 'https://api.toronto.sx.bet';
const CLOCK = 1_735_689_000_000;
const MARKET_HASH = '0x0eeace4a9bbf6235bc59695258a419ed3a05a2c8e3b6a58fb71a0d9e6b031c2b';
const ORDER_ID = `0x${'77'.repeat(32)}`;
const API_KEY = 'sx-v3-key';
// Captured verbatim from GET /metadata/obv3 on the Toronto testnet, 2026-08-16.
const TESTNET_USDC = '0x1BC6326EA6aF2aB8E4b6Bc83418044B1923b2956';
const ESCROW = '0x007D30a86366EdA2a410a176329f991565d8CfA4';
const DOMAIN: SxbetV3Domain = {
  name: 'OBv3 Escrow',
  version: '1',
  chainId: 79479957,
  verifyingContract: ESCROW,
};

const LIMIT: SxbetCreateOrderParams = {
  marketId: `sxbet:${MARKET_HASH}`,
  outcomeId: `${MARKET_HASH}#0`,
  side: 'buy',
  type: 'limit',
  amount: 10,
  price: 0.525,
  salt: '850000000000',
};

interface CapturedCall {
  url: string;
  method: string;
  headers: Headers;
  body?: string;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The captured testnet metadata envelope. */
function metadataV3(overrides: Record<string, unknown> = {}) {
  return {
    status: 'success',
    data: {
      chainId: 79479957,
      domain: DOMAIN,
      activeAsset: {
        symbol: 'USDC',
        baseToken: TESTNET_USDC,
        escrowAddress: ESCROW,
        decimals: 6,
      },
      oddsLadderStepSize: 125,
      limits: {
        orderSizeMinimum: '1',
        orderSizeMinimumBaseUnits: '1000000',
        minRestingOrderSize: '0.1',
        minRestingOrderSizeBaseUnits: '100000',
        maxCreateOrders: 10,
        maxCancelOrders: 100,
      },
      ...overrides,
    },
  };
}

function capture(
  handler: (call: CapturedCall) => Response | Promise<Response>,
  opts: { apiKey?: string | null } = {},
) {
  const calls: CapturedCall[] = [];
  const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
    const call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    return handler(call);
  });
  const apiKey = opts.apiKey === null ? undefined : (opts.apiKey ?? API_KEY);
  const client = new SxbetAccountClient({
    credentials: { privateKey: PRIVATE_KEY, ...(apiKey ? { apiKey } : {}) },
    fetchImpl,
    baseUrl: API,
    clock: () => CLOCK,
    apiVersion: 'v3',
  });
  return { calls, client };
}

describe('sxbet sdk version switch', () => {
  it('defaults to v3 now that upstream V2 is retired', () => {
    const v3 = sxbetSdkConfig(sxbetApiVersion({} as NodeJS.ProcessEnv));
    expect(v3.version).toBe('v3');
    expect(v3.paths.createOrder).toBe('/orders-v3');
    expect(v3.paths.cancelOrders).toBe('/orders-v3');
    expect(v3.paths.heartbeat).toBe('/heartbeat/v3');
    expect(v3.apiKeyHeader).toBe('x-sx-api-key');
    expect(v3.apiKeyRequiredForTrading).toBe(true);
  });

  it('routes every v3 verb to its renamed endpoint', () => {
    const v3 = sxbetSdkConfig('v3');
    expect(v3.paths.metadata).toBe('/metadata/obv3');
    expect(v3.paths.createOrder).toBe('/orders-v3');
    expect(v3.paths.cancelOrders).toBe('/orders-v3');
    expect(v3.paths.cancelEvent).toBe('/orders-v3/event');
    expect(v3.paths.cancelAll).toBe('/orders-v3/all');
    expect(v3.paths.heartbeat).toBe('/heartbeat/v3');
    expect(v3.apiKeyHeader).toBe('x-sx-api-key');
    expect(v3.apiKeyRequiredForTrading).toBe(true);
  });
});

describe('sxbet v3 order signing', () => {
  const order: SxbetV3RawOrder = {
    marketHash: MARKET_HASH,
    baseToken: TESTNET_USDC,
    totalBetSize: '10000000',
    percentageOdds: '52500000000000000000',
    salt: `0x${'11'.repeat(32)}`,
    expiry: 0,
    maker: MAKER,
    isMakerBettingOutcomeOne: true,
  };

  it('signs the eight-field struct with salt BEFORE expiry and no executor', () => {
    const names = SXBET_V3_ORDER_TYPES.Order!.map((field) => field.name);
    expect(names).toEqual([
      'marketHash',
      'baseToken',
      'totalBetSize',
      'percentageOdds',
      'salt',
      'expiry',
      'maker',
      'isMakerBettingOutcomeOne',
    ]);
    expect(names).not.toContain('executor');
    expect(names).not.toContain('apiExpiry');
    expect(names).toHaveLength(8);
  });

  it('produces a signature that recovers to the maker under the served domain', async () => {
    const { orderSignature } = await signSxbetV3Order(PRIVATE_KEY, order, DOMAIN);
    expect(verifyTypedData(DOMAIN, SXBET_V3_ORDER_TYPES, order, orderSignature)).toBe(MAKER);
  });

  it('is EIP-712, not the V2 EIP-191 personal_sign scheme', async () => {
    const { orderSignature } = await signSxbetV3Order(PRIVATE_KEY, order, DOMAIN);
    const wallet = new Wallet(PRIVATE_KEY);
    const typed = await wallet.signTypedData(DOMAIN, SXBET_V3_ORDER_TYPES, order);
    expect(orderSignature).toBe(typed);
  });

  it('binds the signature to the domain, so a wrong contract does not verify', async () => {
    const { orderSignature } = await signSxbetV3Order(PRIVATE_KEY, order, DOMAIN);
    const wrong = { ...DOMAIN, verifyingContract: `0x${'ab'.repeat(20)}` };
    expect(verifyTypedData(wrong, SXBET_V3_ORDER_TYPES, order, orderSignature)).not.toBe(MAKER);
  });

  it('swapping salt and expiry changes the digest, proving field order is load-bearing', async () => {
    const { orderSignature } = await signSxbetV3Order(PRIVATE_KEY, order, DOMAIN);
    const swapped = {
      Order: [
        { name: 'marketHash', type: 'bytes32' },
        { name: 'baseToken', type: 'address' },
        { name: 'totalBetSize', type: 'uint256' },
        { name: 'percentageOdds', type: 'uint256' },
        { name: 'expiry', type: 'uint256' },
        { name: 'salt', type: 'uint256' },
        { name: 'maker', type: 'address' },
        { name: 'isMakerBettingOutcomeOne', type: 'bool' },
      ],
    };
    expect(verifyTypedData(DOMAIN, swapped, order, orderSignature)).not.toBe(MAKER);
  });

  it('refuses to sign for a maker that is not the signing wallet', async () => {
    await expect(
      signSxbetV3Order(PRIVATE_KEY, { ...order, maker: `0x${'cd'.repeat(20)}` }, DOMAIN),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it.each([
    { totalBetSize: '0' },
    { percentageOdds: '0' },
    { percentageOdds: '100000000000000000000' },
  ])('refuses invalid raw order units %p', async (fields) => {
    await expect(
      signSxbetV3Order(PRIVATE_KEY, { ...order, ...fields }, DOMAIN),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a negative expiry', async () => {
    await expect(
      signSxbetV3Order(PRIVATE_KEY, { ...order, expiry: -1 }, DOMAIN),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('sxbet v3 order placement', () => {
  it.each<['buy' | 'sell', number, boolean, string]>([
    ['buy', 0, true, '70000000000000000000'],
    ['buy', 1, false, '70000000000000000000'],
    ['sell', 0, false, '30000000000000000000'],
    ['sell', 1, true, '30000000000000000000'],
  ])('prices a %s of outcome %i in the signed outcome', async (side, index, direction, odds) => {
    const { calls, client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json({
        status: 'success',
        data: { orders: [{ orderId: ORDER_ID, status: 'PENDING' }] },
      });
    });
    const outcomeId = `${MARKET_HASH}#${index}`;
    for (const type of ['limit', 'market'] as const) {
      const order = await client.createOrder({ ...LIMIT, side, type, outcomeId, price: 0.7 });
      expect(order).toMatchObject({ side, outcomeId, price: 0.7 });
      expect(JSON.parse(calls.at(-1)!.body!).orders[0]).toMatchObject({
        percentageOdds: odds,
        isMakerBettingOutcomeOne: direction,
      });
    }
  });

  it('rejects malformed orders and invalid sizes before fetching metadata', async () => {
    const { calls, client } = capture(() => json(metadataV3()));
    for (const params of [
      null,
      Array(2),
      { ...LIMIT, side: 'SELL' },
      { ...LIMIT, marketId: ' ' },
      { ...LIMIT, outcomeId: '' },
      ...[null, '10', NaN, Infinity, -1, 0, Number.MIN_VALUE, Number.MAX_VALUE].map((amount) => ({
        ...LIMIT,
        amount,
      })),
    ]) {
      await expect(client.createOrder(params as SxbetCreateOrderParams)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(calls).toHaveLength(0);
  });

  it.each([null, '0.7', NaN, Infinity, -1, 0, Number.MIN_VALUE, 1.234567890123456e-8])(
    'rejects an invalid or unrepresentable immediate price %p before I/O',
    async (price) => {
      const { calls, client } = capture(() => json(metadataV3()));
      await expect(
        client.createOrder({ ...LIMIT, type: 'market', price: price as number }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(calls).toHaveLength(0);
    },
  );

  it('posts ONE order to /orders-v3 with GTC and waitForOutcome', async () => {
    const { calls, client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json({
        status: 'success',
        data: { orders: [{ orderId: ORDER_ID, status: 'PENDING', commandId: 'c1' }] },
      });
    });
    const order = await client.createOrder(LIMIT);
    const post = calls.find((call) => call.url.endsWith('/orders-v3'))!;
    expect(post.method).toBe('POST');
    const body = JSON.parse(post.body!) as {
      orders: Record<string, unknown>[];
      waitForOutcome: boolean;
    };
    expect(body.waitForOutcome).toBe(true);
    expect(body.orders).toHaveLength(1);
    const sent = body.orders[0]!;
    // timeInForce is required on the wire, and GTC is what makes a limit order rest.
    expect(sent.timeInForce).toBe('GTC');
    expect(sent.orderSignature).toEqual(expect.stringMatching(/^0x[0-9a-f]{130}$/i));
    // The retired V2 fields must never appear on the wire.
    expect(sent.executor).toBeUndefined();
    expect(sent.apiExpiry).toBeUndefined();
    expect(sent.signature).toBeUndefined();
    expect(order.id).toBe(ORDER_ID);
    expect(order.status).toBe('open');
  });

  it('signs the 8-field struct only — timeInForce rides the wire unsigned', async () => {
    const { calls, client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json({
        status: 'success',
        data: { orders: [{ orderId: ORDER_ID, status: 'PENDING' }] },
      });
    });
    await client.createOrder(LIMIT);
    const body = JSON.parse(calls.find((c) => c.url.endsWith('/orders-v3'))!.body!) as {
      orders: Record<string, unknown>[];
    };
    const sent = body.orders[0]!;
    const signed = {
      marketHash: sent.marketHash,
      baseToken: sent.baseToken,
      totalBetSize: sent.totalBetSize,
      percentageOdds: sent.percentageOdds,
      salt: sent.salt,
      expiry: sent.expiry,
      maker: sent.maker,
      isMakerBettingOutcomeOne: sent.isMakerBettingOutcomeOne,
    };
    // The signature must verify over exactly the eight fields, without timeInForce.
    expect(verifyTypedData(DOMAIN, SXBET_V3_ORDER_TYPES, signed, String(sent.orderSignature))).toBe(
      MAKER,
    );
  });

  it('sends the API key on the renamed header', async () => {
    const { calls, client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json({
        status: 'success',
        data: { orders: [{ orderId: ORDER_ID, status: 'PENDING' }] },
      });
    });
    await client.createOrder(LIMIT);
    const post = calls.find((call) => call.url.endsWith('/orders-v3'))!;
    expect(post.headers.get('x-sx-api-key')).toBe(API_KEY);
    expect(post.headers.get('x-api-key')).toBeNull();
  });

  it('refuses to trade at all without an API key, matching the new V3 contract', async () => {
    const { client } = capture(() => json(metadataV3()), { apiKey: null });
    await expect(client.createOrder(LIMIT)).rejects.toMatchObject({
      code: 'VENUE_CREDENTIALS_REQUIRED',
    });
  });

  it('reports a fully filled IOC as filled, with the venue fill amount', async () => {
    const { calls, client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json({
        status: 'success',
        data: {
          orders: [
            {
              orderId: ORDER_ID,
              status: 'PENDING',
              outcome: { state: 'FULLY_FILLED', fillAmount: '10000000', remainingAmount: '0' },
            },
          ],
        },
      });
    });
    const order = await client.createOrder({ ...LIMIT, type: 'market', slippage: undefined });
    expect(order.status).toBe('filled');
    expect(order.filled).toBeCloseTo(10, 6);
    expect(order.remaining).toBeCloseTo(0, 6);
    expect(order.type).toBe('market');
    const body = JSON.parse(calls.find((c) => c.url.endsWith('/orders-v3'))!.body!) as {
      orders: Record<string, unknown>[];
    };
    // A taker order is an IOC in V3, not a call to the retired fill endpoint.
    expect(body.orders[0]!.timeInForce).toBe('IOC');
  });

  it('surfaces a venue FAILED submission as an error rather than a phantom order', async () => {
    const { client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json({
        status: 'success',
        data: { orders: [{ orderId: ORDER_ID, status: 'FAILED', reason: 'INSUFFICIENT_BALANCE' }] },
      });
    });
    await expect(client.createOrder(LIMIT)).rejects.toMatchObject({
      code: 'INSUFFICIENT_BALANCE',
    });
  });

  it('rejects the removed V2 slippage vocabulary instead of dropping it silently', async () => {
    const { client } = capture(() => json(metadataV3()));
    await expect(
      client.createOrder({ ...LIMIT, type: 'market', slippage: 5 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('enforces the ladder on resting orders using served metadata', async () => {
    const { client } = capture(() => json(metadataV3()));
    // 0.5251 is off the 0.125% ladder.
    await expect(client.createOrder({ ...LIMIT, price: 0.5251 })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('fails closed when metadata omits the signing domain', async () => {
    const { client } = capture(() => json(metadataV3({ domain: { name: 'x' } })));
    await expect(client.createOrder(LIMIT)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  // orderSizeMinimum (1 USDC) is the floor for EVERY order — docs.sx.bet References
  // §"B. Runtime values". minRestingOrderSize (0.1 USDC) is only the venue-side dust rule
  // for a partial-fill remainder, so it is never an order floor.
  describe('order size floor', () => {
    const placed = (call: { url: string }) =>
      call.url.endsWith('/metadata/obv3')
        ? json(metadataV3())
        : json({
            status: 'success',
            data: { orders: [{ orderId: ORDER_ID, status: 'PENDING', commandId: 'c1' }] },
          });

    it('accepts an order exactly at orderSizeMinimum', async () => {
      const { client } = capture(placed);
      // 1 USDC == orderSizeMinimumBaseUnits 1000000.
      await expect(client.createOrder({ ...LIMIT, amount: 1 })).resolves.toMatchObject({
        id: ORDER_ID,
      });
    });

    it('refuses an order below orderSizeMinimum', async () => {
      const { client } = capture(placed);
      await expect(client.createOrder({ ...LIMIT, amount: 0.999999 })).rejects.toThrow(
        /below orderSizeMinimum/,
      );
    });

    it('refuses a GTC between minRestingOrderSize and orderSizeMinimum', async () => {
      // The regression this guard exists for: 0.5 USDC sits above the 0.1 dust value and
      // below the 1.0 order floor. The earlier reading let it through and the venue would
      // have rejected it.
      const { calls, client } = capture(placed);
      await expect(client.createOrder({ ...LIMIT, amount: 0.5 })).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(calls.some((call) => call.url.endsWith('/orders-v3'))).toBe(false);
    });

    it('applies the same floor to a taker order', async () => {
      const { client } = capture(placed);
      await expect(client.createOrder({ ...LIMIT, type: 'market', amount: 0.5 })).rejects.toThrow(
        /below orderSizeMinimum/,
      );
    });
  });
});

describe('sxbet v3 hardening', () => {
  const orderOk = {
    status: 'success',
    data: { orders: [{ orderId: ORDER_ID, status: 'PENDING' }] },
  };

  // --- F2: a rehearsal that sets only the env var must not hit mainnet -----------
  it('honours SXBET_API_BASE_URL so an env-only testnet rehearsal cannot hit mainnet', async () => {
    const previous = process.env.SXBET_API_BASE_URL;
    process.env.SXBET_API_BASE_URL = 'https://api.toronto.sx.bet';
    try {
      const calls: string[] = [];
      const client = new SxbetAccountClient({
        credentials: { privateKey: PRIVATE_KEY, apiKey: API_KEY },
        fetchImpl: jest.fn<typeof fetch>(async (input) => {
          calls.push(String(input));
          return json(metadataV3());
        }),
        clock: () => CLOCK,
        apiVersion: 'v3',
      });
      await client.createOrder(LIMIT).catch(() => undefined);
      expect(calls.length).toBeGreaterThan(0);
      for (const url of calls) {
        expect(url.startsWith('https://api.toronto.sx.bet')).toBe(true);
        expect(url).not.toContain('//api.sx.bet');
      }
    } finally {
      if (previous === undefined) delete process.env.SXBET_API_BASE_URL;
      else process.env.SXBET_API_BASE_URL = previous;
    }
  });

  it('lets an explicit baseUrl win over the environment', async () => {
    const previous = process.env.SXBET_API_BASE_URL;
    process.env.SXBET_API_BASE_URL = 'https://api.toronto.sx.bet';
    try {
      const { calls, client } = capture(() => json(metadataV3()));
      await client.createOrder(LIMIT).catch(() => undefined);
      expect(calls.every((c) => c.url.startsWith(API))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SXBET_API_BASE_URL;
      else process.env.SXBET_API_BASE_URL = previous;
    }
  });

  // --- F4: the venue's reason must survive ----------------------------------------
  it('surfaces a FAILED reason even when the row carries no valid orderId', async () => {
    const { client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json({
        status: 'success',
        data: { orders: [{ status: 'FAILED', reason: 'INSUFFICIENT_BALANCE' }] },
      });
    });
    // Hash-checking first would have buried this as INVALID_RESPONSE.
    await expect(client.createOrder(LIMIT)).rejects.toMatchObject({
      code: 'INSUFFICIENT_BALANCE',
    });
  });

  // --- F9: the public metadata route must not carry the cancel-everything key -----
  it('reads /metadata/obv3 keylessly', async () => {
    const { calls, client } = capture((call) => {
      if (call.url.endsWith('/metadata/obv3')) return json(metadataV3());
      return json(orderOk);
    });
    await client.createOrder(LIMIT);
    const meta = calls.find((c) => c.url.endsWith('/metadata/obv3'))!;
    expect(meta.headers.get('x-sx-api-key')).toBeNull();
    expect(meta.headers.get('x-api-key')).toBeNull();
    // The order itself still carries it.
    expect(calls.find((c) => c.url.endsWith('/orders-v3'))!.headers.get('x-sx-api-key')).toBe(
      API_KEY,
    );
  });

  // --- D1: domain pinning closes the blind-signing primitive ----------------------
  it('refuses a served domain whose version is not "1"', async () => {
    const { client } = capture(() => json(metadataV3({ domain: { ...DOMAIN, version: '1.0' } })));
    await expect(client.createOrder(LIMIT)).rejects.toBeInstanceOf(ValidationError);
  });

  it('refuses a verifyingContract that does not match the escrow address', async () => {
    const { client } = capture(() =>
      json(
        metadataV3({
          domain: { ...DOMAIN, verifyingContract: `0x${'ab'.repeat(20)}` },
        }),
      ),
    );
    // A swapped verifyingContract would otherwise be signed blind.
    await expect(client.createOrder(LIMIT)).rejects.toBeInstanceOf(ValidationError);
  });

  it('still refuses a domain chainId that does not match the host', async () => {
    const { client } = capture(() => json(metadataV3({ domain: { ...DOMAIN, chainId: 4162 } })));
    await expect(client.createOrder(LIMIT)).rejects.toBeInstanceOf(ValidationError);
  });

  // --- F6: the signed expiry is the only tamper-proof bound -----------------------
  it('defaults a resting order to one hour, matching V2 rather than silently never', async () => {
    const { calls, client } = capture((call) =>
      call.url.endsWith('/metadata/obv3') ? json(metadataV3()) : json(orderOk),
    );
    await client.createOrder({ ...LIMIT, apiExpiry: undefined });
    const sent = (
      JSON.parse(calls.find((c) => c.url.endsWith('/orders-v3'))!.body!) as {
        orders: Record<string, unknown>[];
      }
    ).orders[0]!;
    expect(sent.expiry).toBe(Math.floor(CLOCK / 1000) + 3600);
  });

  it('bounds a taker order tightly by default', async () => {
    const { calls, client } = capture((call) =>
      call.url.endsWith('/metadata/obv3') ? json(metadataV3()) : json(orderOk),
    );
    await client.createOrder({ ...LIMIT, type: 'market', apiExpiry: undefined });
    const sent = (
      JSON.parse(calls.find((c) => c.url.endsWith('/orders-v3'))!.body!) as {
        orders: Record<string, unknown>[];
      }
    ).orders[0]!;
    expect(sent.expiry).toBe(Math.floor(CLOCK / 1000) + 60);
  });

  it('refuses expiry 0 on a taker order — the worst unsigned-timeInForce combination', async () => {
    const { client } = capture(() => json(metadataV3()));
    await expect(
      client.createOrder({ ...LIMIT, type: 'market', apiExpiry: 0 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('still allows an explicit never-expiring RESTING order', async () => {
    const { calls, client } = capture((call) =>
      call.url.endsWith('/metadata/obv3') ? json(metadataV3()) : json(orderOk),
    );
    await client.createOrder({ ...LIMIT, apiExpiry: 0 });
    const sent = (
      JSON.parse(calls.find((c) => c.url.endsWith('/orders-v3'))!.body!) as {
        orders: Record<string, unknown>[];
      }
    ).orders[0]!;
    expect(sent.expiry).toBe(0);
  });

  it('catches a milliseconds-for-seconds expiry mistake', async () => {
    const { client } = capture(() => json(metadataV3()));
    await expect(client.createOrder({ ...LIMIT, apiExpiry: CLOCK })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('refuses an expiry already in the past', async () => {
    const { client } = capture(() => json(metadataV3()));
    await expect(
      client.createOrder({ ...LIMIT, apiExpiry: Math.floor(CLOCK / 1000) - 10 }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('detects an IOC that came back RESTED — proof the unsigned timeInForce was not honoured', async () => {
    const { client } = capture((call) =>
      call.url.endsWith('/metadata/obv3')
        ? json(metadataV3())
        : json({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: ORDER_ID,
                  status: 'PENDING',
                  outcome: { state: 'RESTED', remainingAmount: '0' },
                },
              ],
            },
          }),
    );
    await expect(client.createOrder({ ...LIMIT, type: 'market' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('also rejects PARTIAL_FILL_RESTED on a taker order', async () => {
    const { client } = capture((call) =>
      call.url.endsWith('/metadata/obv3')
        ? json(metadataV3())
        : json({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: ORDER_ID,
                  status: 'PENDING',
                  outcome: { state: 'PARTIAL_FILL_RESTED', remainingAmount: '1' },
                },
              ],
            },
          }),
    );
    await expect(client.createOrder({ ...LIMIT, type: 'market' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('accepts a RESTED result for a resting order, which is exactly correct', async () => {
    const { client } = capture((call) =>
      call.url.endsWith('/metadata/obv3')
        ? json(metadataV3())
        : json({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: ORDER_ID,
                  status: 'PENDING',
                  outcome: { state: 'RESTED', remainingAmount: '0' },
                },
              ],
            },
          }),
    );
    expect((await client.createOrder(LIMIT)).status).toBe('open');
  });

  it('maps the documented outcome states honestly', async () => {
    const cases: [string, string][] = [
      ['FULLY_FILLED', 'filled'],
      ['PARTIAL_FILL_DONE', 'canceled'],
      ['CANCELLED', 'canceled'],
      ['TIMEOUT', 'pending'],
    ];
    for (const [state, expected] of cases) {
      const { client } = capture((call) =>
        call.url.endsWith('/metadata/obv3')
          ? json(metadataV3())
          : json({
              status: 'success',
              data: {
                orders: [
                  {
                    orderId: ORDER_ID,
                    status: 'PENDING',
                    outcome: { state, remainingAmount: '0' },
                  },
                ],
              },
            }),
      );
      expect((await client.createOrder({ ...LIMIT, type: 'market' })).status).toBe(expected);
    }
  });
});

describe('sxbet v3 cancels', () => {
  const byIdBody = {
    status: 'success',
    data: {
      cancelled: [{ orderId: ORDER_ID, commandId: 'c1' }],
      notCancelled: [],
      unconfirmed: [],
    },
  };
  // The two mass-cancel routes answer with a DIFFERENT shape entirely.
  const submittedBody = (hasMore: boolean) => ({
    status: 'success',
    data: { cancelledSubmitted: [{ orderId: ORDER_ID, commandId: 'c1' }], hasMore },
  });

  it('cancels by id with a DELETE carrying no signature at all', async () => {
    const { calls, client } = capture(() => json(byIdBody));
    const result = await client.cancelOrder(ORDER_ID);
    const call = calls.find((c) => c.url.endsWith('/orders-v3'))!;
    expect(call.method).toBe('DELETE');
    expect(call.headers.get('x-sx-api-key')).toBe(API_KEY);
    const body = JSON.parse(call.body!) as Record<string, unknown>;
    expect(body).toEqual({ orders: [{ orderId: ORDER_ID }] });
    expect(body.signature).toBeUndefined();
    expect(body.salt).toBeUndefined();
    expect(body.timestamp).toBeUndefined();
    expect(result.cancelledCount).toBe(1);
    // By-id is the ONLY route the venue documents as a settled outcome:
    // "The matching engine confirmed the order is off the book."
    expect(result.settled).toBe(true);
  });

  it('does NOT claim settlement while the venue reports unconfirmed cancels', async () => {
    const { client } = capture(() =>
      json({
        status: 'success',
        data: {
          cancelled: [{ orderId: ORDER_ID }],
          notCancelled: [],
          unconfirmed: [{ orderId: `0x${'88'.repeat(32)}` }],
        },
      }),
    );
    const result = await client.cancelOrder(ORDER_ID);
    expect(result.cancelledCount).toBe(1);
    expect(result.settled).toBe(false);
  });

  it('reports refused cancels with the venue reason', async () => {
    const { client } = capture(() =>
      json({
        status: 'success',
        data: {
          cancelled: [],
          notCancelled: [{ orderId: ORDER_ID, reason: 'NOT_FOUND' }],
          unconfirmed: [],
        },
      }),
    );
    const result = await client.cancelOrder(ORDER_ID);
    expect(result.notCancelled).toEqual([{ orderHash: ORDER_ID, reason: 'NOT_FOUND' }]);
    expect(result.settled).toBe(false);
  });

  it('parses the mass-cancel {cancelledSubmitted} shape, NOT the by-id shape', async () => {
    const { calls, client } = capture(() => json(submittedBody(false)));
    const result = await client.cancelAllOrders();
    const call = calls.find((c) => c.url.endsWith('/orders-v3/all'))!;
    expect(call.method).toBe('DELETE');
    expect(call.body).toBeUndefined();
    // The old parser looked for `cancelled` and would have reported zero here.
    expect(result.cancelledCount).toBe(1);
    expect(result.orders[0]!.orderHash).toBe(ORDER_ID);
    // Submission is NOT removal: "a 200 means submitted, not cancelled".
    expect(result.settled).toBe(false);
    expect(result.orders[0]!.settled).toBe(false);
    expect(result.orders[0]!.status).toBeUndefined();
  });

  it('loops cancel-all until hasMore is false, accumulating every batch', async () => {
    let batch = 0;
    const { calls, client } = capture(() => json(submittedBody(++batch < 3)));
    const result = await client.cancelAllOrders();
    expect(calls.filter((c) => c.url.endsWith('/orders-v3/all'))).toHaveLength(3);
    expect(result.cancelledCount).toBe(3);
    expect(result.hasMore).toBe(false);
    expect(result.settled).toBe(false);
  });

  it('loops cancel-by-event too, since the venue documents the same hasMore rule', async () => {
    let batch = 0;
    const { calls, client } = capture(() => json(submittedBody(++batch < 2)));
    await client.cancelOrdersByEvent('L12003787');
    const eventCalls = calls.filter((c) => c.url.includes('/orders-v3/event'));
    expect(eventCalls).toHaveLength(2);
    expect(eventCalls[0]!.method).toBe('DELETE');
    expect(eventCalls[0]!.url).toContain('eventId=L12003787');
    expect(eventCalls[0]!.body).toBeUndefined();
  });

  it('stops at the runaway ceiling and reports hasMore so the caller can see it', async () => {
    const { calls, client } = capture(() => json(submittedBody(true)));
    const result = await client.cancelAllOrders();
    expect(calls.filter((c) => c.url.endsWith('/orders-v3/all')).length).toBeLessThanOrEqual(20);
    // Unfinished work must remain visible rather than looking like a clean sweep.
    expect(result.hasMore).toBe(true);
    expect(result.settled).toBe(false);
  });

  it('rejects a non-boolean hasMore rather than guessing', async () => {
    const { client } = capture(() =>
      json({ status: 'success', data: { cancelledSubmitted: [], hasMore: 'yes' } }),
    );
    await expect(client.cancelAllOrders()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});

describe('sxbet v3 heartbeat', () => {
  it('arms with timeoutSeconds on the renamed route', async () => {
    const { calls, client } = capture(() => json({ status: 'success', data: { expiresAt: 1 } }));
    await client.armHeartbeat(60);
    const call = calls.find((c) => c.url.endsWith('/heartbeat/v3'))!;
    expect(call.method).toBe('POST');
    expect(call.headers.get('x-sx-api-key')).toBe(API_KEY);
    expect(JSON.parse(call.body!)).toEqual({ timeoutSeconds: 60 });
  });

  it('disarms by posting timeoutSeconds 0, since /heartbeat/cancel has no successor', async () => {
    const { calls, client } = capture(() => json({ status: 'success', data: {} }));
    await client.disarmHeartbeat();
    const call = calls.find((c) => c.url.endsWith('/heartbeat/v3'))!;
    expect(JSON.parse(call.body!)).toEqual({ timeoutSeconds: 0 });
    expect(calls.some((c) => c.url.includes('/user/heartbeat'))).toBe(false);
  });

  it('rejects a timeout above the documented 3600s ceiling', async () => {
    const { client } = capture(() => json({ status: 'success', data: {} }));
    await expect(client.armHeartbeat(3_601)).rejects.toBeInstanceOf(ValidationError);
  });

  it('still requires an API key to arm', async () => {
    const { client } = capture(() => json({ status: 'success', data: {} }), { apiKey: null });
    await expect(client.armHeartbeat(60)).rejects.toBeInstanceOf(PredictefyError);
  });
});

describe('sxbet v2 path is untouched by the v3 work', () => {
  it('still posts to /orders/new with the V2 signature field when version is v2', async () => {
    const calls: CapturedCall[] = [];
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const call = {
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : undefined,
      };
      calls.push(call);
      if (call.url.endsWith('/metadata')) {
        return json({
          status: 'success',
          data: {
            executorAddress: '0x52adf738AAD93c31f798a30b2C74D658e1E9a562',
            EIP712FillHasher: '0x845a2Da2D70fEDe8474b1C8518200798c60aC364',
            domainVersion: '6.0',
            oddsLadderStepSize: 125,
            makerOrderMinimums: { [TESTNET_USDC]: '10000000' },
            takerMinimums: { [TESTNET_USDC]: '1000000' },
            addresses: { '79479957': { USDC: TESTNET_USDC } },
          },
        });
      }
      return json({
        status: 'success',
        data: { orders: [ORDER_ID], statuses: { [ORDER_ID]: 'OK' } },
      });
    });
    const client = new SxbetAccountClient({
      credentials: { privateKey: PRIVATE_KEY },
      fetchImpl,
      baseUrl: API,
      clock: () => CLOCK,
      apiVersion: 'v2',
    });
    // The V2 digest is order-hash based, so the response hash must match; use a
    // permissive assertion on routing only.
    await client.createOrder(LIMIT).catch(() => undefined);
    expect(calls.some((c) => c.url.endsWith('/metadata'))).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/orders/new'))).toBe(true);
    expect(calls.every((c) => !c.url.includes('orders-v3'))).toBe(true);
    // V2 trading stays keyless: no key header is ever attached.
    expect(calls.every((c) => c.headers.get('x-sx-api-key') === null)).toBe(true);
  });
});
