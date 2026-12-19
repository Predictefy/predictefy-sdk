// limitless-trading.test.ts — fixed EIP-712 vectors (pinning the verified v3 simple domain) and
// venue-origin isolation for the client-side Limitless Base CTF path.
import { describe, expect, it, jest } from '@jest/globals';
import {
  LIMITLESS_BASE_CHAIN_ID,
  LIMITLESS_V3_SIMPLE_EXCHANGE,
  NotSupportedError,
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
          venue: { exchange: EXCHANGE, adapter: null },
          tokens: { yes: TOKEN_YES, no: TOKEN_NO },
        });
      }
      if (url === `${API}/profiles/public/${OWNER}` && method === 'GET') {
        return json({ id: 4242, rank: { feeRateBps: 100 } });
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
          tradeType: 'clob',
          marketType: 'single',
          status: 'FUNDED',
          expired: false,
          venue: { exchange: EXCHANGE, adapter: null },
          tokens: { yes: TOKEN_YES, no: TOKEN_NO },
        });
      }
      if (url === `${API}/profiles/public/${OWNER}` && method === 'GET') {
        return json({ id: 4242, rank: { feeRateBps: 100 } });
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
