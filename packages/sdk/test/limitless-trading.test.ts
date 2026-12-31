// limitless-trading.test.ts — fixed EIP-712 vectors (pinning the verified v3 simple domain) and
// venue-origin isolation for the client-side Limitless Base CTF path.
import { describe, expect, it, jest } from '@jest/globals';
import {
  LIMITLESS_BASE_CHAIN_ID,
  LIMITLESS_V3_SIMPLE_EXCHANGE,
  NotSupportedError,
  ValidationError,
  buildLimitlessOrder,
  createVenueAccountsClient,
  signLimitlessOrder,
} from '../src/index.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const API = 'https://limitless.example.test';
const SLUG = 'doge-up-or-down-daily-1783612800';
const TOKEN_YES = '74342822607920627529671190134784974807193804148539661920621719393105547397621';
const TOKEN_NO = '11223344556677889900112233445566778899001122334455667788990011223344556677889';
const EXCHANGE = '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5';
const NEG_RISK_EXCHANGE = '0xe3E00BA3a9888d1DE4834269f62ac008b4BB5C47';
const NEG_RISK_ADAPTER = '0x6151EF8368b6316c1aa3C68453EF083ad31E712D';
const SALT = 1_700_000_000_000_000;
const ORDER_ID = 'limitless-order-123';
// Pinned deterministic vector: BUY 1.25 shares @ 0.57 of TOKEN_YES, feeRateBps 100, salt SALT, exp 0.
const ORDER_HASH = '0x8fe4caa07708762937a5ef6705e4aa8b775e171ee34b71bd0d068b8f799ec48c';
const SIGNATURE =
  '0x8feec9a3c10d849b7d53fdda255106623b9e559d98fa4e3323cd800b7110dc01' +
  '1fcbc9d900dc07f245b899ea7a65fa6525df5bd642666e0c5a0bef7bde1cc0c71c';

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Limitless fixed order vectors', () => {
  it('builds the CTF EOA order and signs the Base v3 simple domain deterministically', async () => {
    const order = buildLimitlessOrder({
      owner: OWNER,
      tokenId: TOKEN_YES,
      side: 'buy',
      amount: 1.25,
      price: 0.57,
      feeRateBps: 100,
      salt: SALT,
      expiration: 0,
    });

    expect(order).toEqual({
      salt: SALT,
      maker: OWNER,
      signer: OWNER,
      taker: '0x0000000000000000000000000000000000000000',
      tokenId: TOKEN_YES,
      makerAmount: 712_500,
      takerAmount: 1_250_000,
      expiration: '0',
      nonce: 0,
      feeRateBps: 100,
      side: 0,
      signatureType: 0,
    });
    await expect(signLimitlessOrder(PRIVATE_KEY, order)).resolves.toEqual({
      orderHash: ORDER_HASH,
      signature: SIGNATURE,
    });
    expect(LIMITLESS_BASE_CHAIN_ID).toBe(8453);
    expect(LIMITLESS_V3_SIMPLE_EXCHANGE).toBe(EXCHANGE);
  });

  it('rounds fractional collateral atoms within both limits and rejects zero bids', async () => {
    const args = {
      owner: OWNER,
      tokenId: TOKEN_YES,
      amount: 1.000001,
      price: 0.57,
      feeRateBps: 100,
      salt: SALT,
      expiration: 0,
    };
    const buy = buildLimitlessOrder({ ...args, side: 'buy' });
    expect(buy.makerAmount).toBe(570000);
    expect(buildLimitlessOrder({ ...args, side: 'sell' }).takerAmount).toBe(570001);
    expect(() => buildLimitlessOrder({ ...args, side: 'buy', amount: 0.000001 })).toThrow();
    expect(() =>
      buildLimitlessOrder({ ...args, side: 'buy', price: 0.5699999999999998 }),
    ).toThrow();
    await expect(signLimitlessOrder(PRIVATE_KEY, { ...buy, makerAmount: 0 })).rejects.toThrow();
  });

  it('mirrors the sell leg so the limit price bound holds in both directions', () => {
    const sell = buildLimitlessOrder({
      owner: OWNER,
      tokenId: TOKEN_YES,
      side: 'sell',
      amount: 1.25,
      price: 0.57,
      feeRateBps: 100,
      salt: SALT,
      expiration: 0,
    });
    // SELL swaps the legs: shares in, USDC out — the same 712500/1250000 atoms flipped.
    expect(sell).toMatchObject({ side: 1, makerAmount: 1_250_000, takerAmount: 712_500 });
  });

  it('rejects prices and amounts finer than the venue 6-decimal resolution', () => {
    expect(() =>
      buildLimitlessOrder({
        owner: OWNER,
        tokenId: TOKEN_YES,
        side: 'buy',
        amount: 1.25,
        price: 0.5712345,
        feeRateBps: 100,
        salt: SALT,
        expiration: 0,
      }),
    ).toThrow();
    expect(() =>
      buildLimitlessOrder({
        owner: OWNER,
        tokenId: TOKEN_YES,
        side: 'buy',
        amount: 1.2345678,
        price: 0.57,
        feeRateBps: 100,
        salt: SALT,
        expiration: 0,
      }),
    ).toThrow();
  });
});

describe('Limitless venue-direct trading', () => {
  it('verifies the market, signs locally, places, and cancels through Limitless only', async () => {
    const calls: Array<{
      url: string;
      method: string;
      headers: Headers;
      body?: string;
      redirect?: RequestInit['redirect'];
    }> = [];
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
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

      if (url === `${API}/markets/${SLUG}` && method === 'GET') {
        return json({
          id: 318070,
          slug: SLUG,
          tradeType: 'clob',
          marketType: 'single',
          status: 'FUNDED',
          expired: false,
          metadata: { fee: true },
          venue: { exchange: EXCHANGE, adapter: null },
          tokens: { yes: TOKEN_YES, no: TOKEN_NO },
        });
      }
      if (url === `${API}/profiles/public/${OWNER}` && method === 'GET') {
        return json({ id: 4242, effectiveFeeRateBps: 100 });
      }
      if (url === `${API}/orders` && method === 'POST') {
        const submitted = JSON.parse(body ?? '{}') as { order?: { signature?: string } };
        return json({
          order: {
            id: ORDER_ID,
            status: 'LIVE',
            signature: submitted.order?.signature,
            maker: OWNER,
            tokenId: TOKEN_YES,
            side: 'BUY',
          },
        });
      }
      if (url === `${API}/orders/${ORDER_ID}` && method === 'DELETE') {
        return json({ order: { id: ORDER_ID, status: 'CANCELLED' } });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    });

    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      limitlessSalt: () => SALT,
      clock: () => 1_700_000_000_000,
      venueCredentials: { limitless: { privateKey: PRIVATE_KEY, apiKey: 'limitless-key' } },
    });

    const placed = await accounts.limitless.createOrder({
      marketId: SLUG,
      outcomeId: TOKEN_YES,
      side: 'buy',
      type: 'limit',
      amount: 1.25,
      price: 0.57,
    });
    const canceled = await accounts.limitless.cancelOrder(placed.id);

    expect(placed).toMatchObject({
      id: ORDER_ID,
      marketId: SLUG,
      outcomeId: TOKEN_YES,
      side: 'buy',
      type: 'limit',
      price: 0.57,
      amount: 1.25,
      status: 'open',
      filled: 0,
      remaining: 1.25,
      timestamp: 1_700_000_000_000,
      txHash: null,
      chain: 'base',
    });
    expect(canceled).toMatchObject({ id: ORDER_ID, status: 'canceled', remaining: 0 });

    const place = calls.find((call) => call.url === `${API}/orders` && call.method === 'POST')!;
    const placedBody = JSON.parse(place.body ?? '{}') as Record<string, unknown>;
    expect(place.headers.get('x-api-key')).toBe('limitless-key');
    expect(placedBody).toMatchObject({ orderType: 'GTC', marketSlug: SLUG, ownerId: 4242 });
    // The signed struct on the wire is exactly the pinned fixed vector (same signature).
    expect(placedBody.order).toMatchObject({
      salt: SALT,
      maker: OWNER,
      signer: OWNER,
      taker: '0x0000000000000000000000000000000000000000',
      tokenId: TOKEN_YES,
      makerAmount: 712_500,
      takerAmount: 1_250_000,
      expiration: '0',
      nonce: 0,
      feeRateBps: 100,
      side: 0,
      signatureType: 0,
      price: 0.57,
      signature: SIGNATURE,
    });

    const cancel = calls.find((call) => call.method === 'DELETE')!;
    expect(cancel.url).toBe(`${API}/orders/${ORDER_ID}`);
    expect(cancel.headers.get('x-api-key')).toBe('limitless-key');
    // Every request went to the configured Limitless origin — nothing to any other host.
    expect(calls.every((call) => call.url.startsWith(API))).toBe(true);
    // Market, profile, place, and cancel all refuse redirects so credentials and signed orders stay put.
    expect(calls.map((call) => call.method).sort()).toEqual(['DELETE', 'GET', 'GET', 'POST']);
    expect(calls.map((call) => call.redirect)).toEqual(calls.map(() => 'error'));
  });

  it('rejects a response that does not reference the submitted order', async () => {
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `${API}/markets/${SLUG}` && method === 'GET') {
        return json({
          slug: SLUG,
          tradeType: 'clob',
          marketType: 'single',
          status: 'FUNDED',
          expired: false,
          metadata: { fee: true },
          venue: { exchange: EXCHANGE, adapter: null },
          tokens: { yes: TOKEN_YES, no: TOKEN_NO },
        });
      }
      if (url === `${API}/profiles/public/${OWNER}` && method === 'GET') {
        return json({ id: 4242, effectiveFeeRateBps: 100 });
      }
      if (url === `${API}/orders` && method === 'POST') {
        // Venue echoes a mismatched signature — must be rejected, not trusted.
        return json({ order: { id: ORDER_ID, status: 'LIVE', signature: '0xdeadbeef' } });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      limitlessSalt: () => SALT,
      venueCredentials: { limitless: { privateKey: PRIVATE_KEY, apiKey: 'limitless-key' } },
    });
    await expect(
      accounts.limitless.createOrder({
        marketId: SLUG,
        outcomeId: TOKEN_YES,
        side: 'buy',
        type: 'limit',
        amount: 1.25,
        price: 0.57,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('refuses unsupported markets, market orders, and unserved verbs with typed errors', async () => {
    const fetchImpl = jest.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === `${API}/markets/${SLUG}`) {
        // A neg-risk market: correct name/version but a different, un-armed exchange + adapter.
        return json({
          tradeType: 'clob',
          marketType: 'single',
          status: 'FUNDED',
          expired: false,
          venue: { exchange: NEG_RISK_EXCHANGE, adapter: NEG_RISK_ADAPTER },
          tokens: { yes: TOKEN_YES, no: TOKEN_NO },
        });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      venueCredentials: { limitless: { privateKey: PRIVATE_KEY, apiKey: 'limitless-key' } },
    });

    await expect(
      accounts.limitless.createOrder({
        marketId: SLUG,
        outcomeId: TOKEN_YES,
        side: 'buy',
        type: 'market',
        amount: 1,
      }),
    ).rejects.toBeInstanceOf(NotSupportedError);
    await expect(
      accounts.limitless.createOrder({
        marketId: SLUG,
        outcomeId: TOKEN_YES,
        side: 'buy',
        type: 'limit',
        amount: 1.25,
        price: 0.57,
      }),
    ).rejects.toBeInstanceOf(NotSupportedError);
    await expect(accounts.limitless.fetchBalance()).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
    });
    await expect(accounts.limitless.fetchPositions()).rejects.toMatchObject({
      code: 'VENUE_CREDENTIALS_REQUIRED',
    });
  });

  it('requires credentials and refuses smart-wallet (maker != signer) signing', async () => {
    const noCreds = createVenueAccountsClient({});
    await expect(
      noCreds.limitless.createOrder({
        marketId: SLUG,
        outcomeId: TOKEN_YES,
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'VENUE_CREDENTIALS_REQUIRED' });

    const smart = createVenueAccountsClient({
      venueCredentials: {
        limitless: {
          privateKey: PRIVATE_KEY,
          apiKey: 'limitless-key',
          walletAddress: '0x000000000000000000000000000000000000dEaD',
        },
      },
    });
    await expect(
      smart.limitless.createOrder({
        marketId: SLUG,
        outcomeId: TOKEN_YES,
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: 0.5,
      }),
    ).rejects.toBeInstanceOf(NotSupportedError);
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readPostedOrder(rawBody: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawBody);
  if (!isRecord(parsed) || !isRecord(parsed.order)) {
    throw new Error('expected POST /orders payload with an order object');
  }
  return parsed.order;
}

describe('Limitless live feeRateBps resolution and outcomeId mapping', () => {
  function setupOrderHarness(options: {
    marketOverrides?: Record<string, unknown>;
    profile?: Record<string, unknown>;
  }) {
    const postedOrders: Array<Record<string, unknown>> = [];
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });

      if (url === `${API}/markets/${SLUG}` && method === 'GET') {
        return json({
          id: 318070,
          slug: SLUG,
          tradeType: 'clob',
          marketType: 'single',
          status: 'FUNDED',
          expired: false,
          metadata: { fee: false },
          venue: { exchange: EXCHANGE, adapter: null },
          tokens: { yes: TOKEN_YES, no: TOKEN_NO },
          ...options.marketOverrides,
        });
      }
      if (url === `${API}/profiles/public/${OWNER}` && method === 'GET') {
        return json(options.profile ?? { id: 4242 });
      }
      if (url === `${API}/orders` && method === 'POST') {
        const order = readPostedOrder(typeof init?.body === 'string' ? init.body : '{}');
        postedOrders.push(order);
        return json({
          order: {
            id: ORDER_ID,
            status: 'LIVE',
            signature: order.signature,
            maker: order.maker,
            tokenId: order.tokenId,
            side: order.side,
          },
        });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    });

    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      limitlessSalt: () => SALT,
      clock: () => 1_700_000_000_000,
      venueCredentials: { limitless: { privateKey: PRIVATE_KEY, apiKey: 'limitless-key' } },
    });

    return { accounts, postedOrders, calls };
  }

  it('signs and submits feeRateBps 0 on a fee-disabled market (not 100)', async () => {
    const { accounts, postedOrders } = setupOrderHarness({ profile: { id: 4242 } });

    await accounts.limitless.createOrder({
      marketId: SLUG,
      outcomeId: TOKEN_YES,
      side: 'buy',
      type: 'limit',
      amount: 1.25,
      price: 0.57,
    });

    expect(postedOrders).toHaveLength(1);
    const expected = await signLimitlessOrder(
      PRIVATE_KEY,
      buildLimitlessOrder({
        owner: OWNER,
        tokenId: TOKEN_YES,
        side: 'buy',
        amount: 1.25,
        price: 0.57,
        feeRateBps: 0,
        salt: SALT,
        expiration: 0,
      }),
    );
    expect(postedOrders[0]).toMatchObject({
      feeRateBps: 0,
      tokenId: TOKEN_YES,
      signature: expected.signature,
    });
  });

  const COLLATERAL_MARKET = {
    metadata: { fee: true },
    venue: { exchange: EXCHANGE, adapter: null, feeModuleType: 'COLLATERAL' },
  };
  const FEE_ENABLED_MARKET = { metadata: { fee: true } };
  const baseOrder = {
    marketId: SLUG,
    outcomeId: TOKEN_YES,
    side: 'buy' as const,
    type: 'limit' as const,
    amount: 1.25,
    price: 0.57,
  };

  it.each([
    ['COLLATERAL', COLLATERAL_MARKET],
    ['fee-disabled', { metadata: { fee: false } }],
  ])('signs 0 on a %s market and rejects a nonzero override', async (_name, marketOverrides) => {
    const { accounts, postedOrders, calls } = setupOrderHarness({
      marketOverrides,
      profile: { id: 4242, effectiveFeeRateBps: 100 },
    });

    await expect(
      accounts.limitless.createOrder({ ...baseOrder, feeRateBps: 25 }),
    ).rejects.toMatchObject({
      constructor: ValidationError,
      message: 'feeRateBps must be 0 on this Limitless market',
    });
    // Refused right after the market lookup: nothing was signed or posted.
    expect(calls).toHaveLength(1);

    await accounts.limitless.createOrder(baseOrder);
    await accounts.limitless.createOrder({ ...baseOrder, feeRateBps: 0 });
    expect(postedOrders.map((order) => order.feeRateBps)).toEqual([0, 0]);
  });

  it.each<[string, Record<string, unknown>, number | undefined, number]>([
    ['profile effectiveFeeRateBps', { effectiveFeeRateBps: 150 }, undefined, 150],
    ['a profile rate of 0', { effectiveFeeRateBps: 0 }, undefined, 0],
    [
      'effective rate, not rank',
      { effectiveFeeRateBps: 150, rank: { feeRateBps: 200 } },
      undefined,
      150,
    ],
    ['profile feeRateBps', { feeRateBps: 60 }, undefined, 60],
    ['caller override without a profile rate', {}, 25, 25],
    ['caller override over the profile rate', { effectiveFeeRateBps: 150 }, 25, 25],
  ])('signs the owner rate on a fee-enabled market: %s', async (_name, profile, override, rate) => {
    const { accounts, postedOrders } = setupOrderHarness({
      marketOverrides: FEE_ENABLED_MARKET,
      profile: { id: 4242, ...profile },
    });
    await accounts.limitless.createOrder({ ...baseOrder, feeRateBps: override });

    const expected = await signLimitlessOrder(
      PRIVATE_KEY,
      buildLimitlessOrder({
        owner: OWNER,
        tokenId: TOKEN_YES,
        side: 'buy',
        amount: 1.25,
        price: 0.57,
        feeRateBps: rate,
        salt: SALT,
        expiration: 0,
      }),
    );
    expect(postedOrders).toHaveLength(1);
    expect(postedOrders[0]).toMatchObject({ feeRateBps: rate, signature: expected.signature });
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['absent', {}, {}],
    ['null', {}, { effectiveFeeRateBps: null }],
    ['malformed', {}, { effectiveFeeRateBps: '150' }],
    // Venue docs: a profile cap can lower the rank rate, so rank is never the signed rate.
    ['rank only', {}, { rank: { feeRateBps: 200 } }],
    ['market rate only', { feeRateBps: 50 }, {}],
  ])(
    'refuses to sign a fee-enabled market when the owner rate is unavailable: %s',
    async (_name, market, profile) => {
      const { accounts, postedOrders } = setupOrderHarness({
        marketOverrides: { ...FEE_ENABLED_MARKET, ...market },
        profile: { id: 4242, ...profile },
      });
      await expect(accounts.limitless.createOrder(baseOrder)).rejects.toMatchObject({
        constructor: ValidationError,
        message: expect.stringContaining(
          'feeRateBps is required on a fee-enabled Limitless market',
        ),
      });
      expect(postedOrders).toHaveLength(0);
    },
  );

  it.each([undefined, null, {}, { fee: null }, { fee: 'false' }])(
    'refuses to sign when the market fee mode is unknown: %p',
    async (metadata) => {
      const { accounts, postedOrders } = setupOrderHarness({
        marketOverrides: { metadata },
        profile: { id: 4242, effectiveFeeRateBps: 100 },
      });
      await expect(accounts.limitless.createOrder(baseOrder)).rejects.toMatchObject({
        message: 'Limitless market fee mode could not be determined',
      });
      expect(postedOrders).toHaveLength(0);
    },
  );

  it.each([undefined, null, '', 42, 'another-market'])(
    'rejects side-based outcomes when the response slug is %p',
    async (slug) => {
      for (const outcomeId of [`${SLUG}:yes`, `${SLUG}:no`, 'yes', 'no']) {
        const { accounts, postedOrders } = setupOrderHarness({ marketOverrides: { slug } });
        await expect(
          accounts.limitless.createOrder({ ...baseOrder, outcomeId }),
        ).rejects.toMatchObject({
          code: 'INVALID_RESPONSE',
          message: expect.stringContaining('slug'),
        });
        expect(postedOrders).toHaveLength(0);
      }
    },
  );

  it('maps <slug>:yes, <slug>:no (case-insensitive), explicit yes/no, and raw token ids', async () => {
    const cases: Array<{ outcomeId: string; expectedTokenId: string }> = [
      { outcomeId: `${SLUG}:yes`, expectedTokenId: TOKEN_YES },
      { outcomeId: `${SLUG}:no`, expectedTokenId: TOKEN_NO },
      { outcomeId: `${SLUG}:YES`, expectedTokenId: TOKEN_YES },
      { outcomeId: `${SLUG}:NO`, expectedTokenId: TOKEN_NO },
      { outcomeId: 'yes', expectedTokenId: TOKEN_YES },
      { outcomeId: 'no', expectedTokenId: TOKEN_NO },
      { outcomeId: 'YES', expectedTokenId: TOKEN_YES },
      { outcomeId: TOKEN_YES, expectedTokenId: TOKEN_YES },
      { outcomeId: TOKEN_NO, expectedTokenId: TOKEN_NO },
    ];

    for (const testCase of cases) {
      const { accounts, postedOrders } = setupOrderHarness({ profile: { id: 4242 } });
      const placed = await accounts.limitless.createOrder({
        marketId: SLUG,
        outcomeId: testCase.outcomeId,
        side: 'buy',
        type: 'limit',
        amount: 1.25,
        price: 0.57,
      });
      const expectedSig = await signLimitlessOrder(
        PRIVATE_KEY,
        buildLimitlessOrder({
          owner: OWNER,
          tokenId: testCase.expectedTokenId,
          side: 'buy',
          amount: 1.25,
          price: 0.57,
          feeRateBps: 0,
          salt: SALT,
          expiration: 0,
        }),
      );
      expect(placed.outcomeId).toBe(testCase.expectedTokenId);
      expect(postedOrders[0]).toMatchObject({
        tokenId: testCase.expectedTokenId,
        feeRateBps: 0,
        signature: expectedSig.signature,
      });
    }
  });

  it('rejects mismatched slugs, invalid outcomeIds, and out-of-range feeRateBps overrides fail-closed', async () => {
    const { accounts, calls } = setupOrderHarness({ profile: { id: 4242 } });

    await expect(
      accounts.limitless.createOrder({
        marketId: SLUG,
        outcomeId: 'other-market-slug:yes',
        side: 'buy',
        type: 'limit',
        amount: 1.25,
        price: 0.57,
      }),
    ).rejects.toMatchObject({
      constructor: ValidationError,
      code: 'BAD_REQUEST',
      message: expect.stringContaining('does not match marketId'),
    });

    for (const badOutcome of [
      '',
      '   ',
      ':yes',
      `${SLUG}:`,
      `${SLUG}:maybe`,
      ` ${SLUG} :yes`,
      'not-a-valid-outcome',
    ]) {
      await expect(
        accounts.limitless.createOrder({
          marketId: SLUG,
          outcomeId: badOutcome,
          side: 'buy',
          type: 'limit',
          amount: 1.25,
          price: 0.57,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }

    for (const badFee of [-1, 1_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        accounts.limitless.createOrder({
          marketId: SLUG,
          outcomeId: `${SLUG}:yes`,
          side: 'buy',
          type: 'limit',
          amount: 1.25,
          price: 0.57,
          feeRateBps: badFee,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }

    // All boundary rejections above fail locally before any venue request is made.
    expect(calls).toHaveLength(0);

    // A numeric token id that does not belong to the requested market is rejected after lookup.
    await expect(
      accounts.limitless.createOrder({
        marketId: SLUG,
        outcomeId: '999999999999999999',
        side: 'buy',
        type: 'limit',
        amount: 1.25,
        price: 0.57,
      }),
    ).rejects.toMatchObject({
      constructor: ValidationError,
      code: 'BAD_REQUEST',
      message: 'Limitless outcomeId is not a token of the requested market',
    });
  });
});
