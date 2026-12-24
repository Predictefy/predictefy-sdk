// venue-accounts.test.ts — SDK-side venue account reads with client-held credentials.
// These tests prove venue credentials stay out of Predictefy reads requests.
import { constants, generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { Predictefy, createVenueAccountsClient } from '../src/index.js';
import { fetchVenueJson, finiteNumber } from '../src/venue-accounts/shared.js';
import { fakeFetch, jsonResponse, ok, parseUrl } from './helpers.js';

const READS = 'https://reads.example.test';
const HL_ADDRESS = '0x1111111111111111111111111111111111111111';
const POLY_ADDRESS = '0x2222222222222222222222222222222222222222';
const SMARKETS_EMAIL = 'trader@example.test';
const SMARKETS_PASSWORD = 'smarkets-full-account-password';
const MYRIAD_PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const POLYMARKET_US_KEY_ID = 'pm-access-key-id';
const POLYMARKET_US_SECRET_KEY = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
const LIMITLESS_PRIVATE_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const SXBET_API = 'https://api.sx.bet';
const SXBET_PRIVATE_KEY = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SXBET_API_KEY = 'sxbet-heartbeat-only-api-key';
const SXBET_RPC = 'https://sxbet-rpc-secret.example.test';
const SXBET_USDC = '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
const SXBET_ORDER_HASH = `0x${'33'.repeat(32)}`;

function exportPem(key: ReturnType<typeof generateKeyPairSync>['privateKey']): string {
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function sxbetMetadata(): Response {
  return jsonResponse({
    status: 'success',
    data: {
      executorAddress: '0x52adf738AAD93c31f798a30b2C74D658e1E9a562',
      EIP712FillHasher: '0x845a2Da2D70fEDe8474b1C8518200798c60aC364',
      domainVersion: '6.0',
      oddsLadderStepSize: 125,
      makerOrderMinimums: { [SXBET_USDC]: '10000000' },
      takerMinimums: { [SXBET_USDC]: '1000000' },
      addresses: { '4162': { USDC: SXBET_USDC } },
    },
  });
}

function sxbetCancelResult(): Response {
  return jsonResponse({
    status: 'success',
    data: {
      cancelledCount: 1,
      orders: [
        {
          orderHash: SXBET_ORDER_HASH,
          status: 'INACTIVE',
          pendingFillAmount: '0',
          pendingFills: [],
        },
      ],
      notCancelled: [],
    },
  });
}

describe('finiteNumber', () => {
  it.each(['', '   ', '\t\n'])('rejects blank input %p', (value) => {
    expect(finiteNumber(value)).toBeNull();
  });

  it.each(['1.2.3', 'NaN', 'Infinity', NaN, Infinity, -Infinity])(
    'rejects invalid or non-finite input %p',
    (value) => {
      expect(finiteNumber(value)).toBeNull();
    },
  );

  it.each([
    ['0', 0],
    [0, 0],
    [' 1.25 ', 1.25],
  ])('parses finite input %p', (value, expected) => {
    expect(finiteNumber(value)).toBe(expected);
  });
});

describe('venueCredentials isolation', () => {
  const originalSxbetApiVersion = process.env.SXBET_API_VERSION;
  beforeEach(() => {
    // This assertion signs the retained V2 mass-cancel request shape.
    process.env.SXBET_API_VERSION = 'v2';
  });
  afterEach(() => {
    if (originalSxbetApiVersion === undefined) delete process.env.SXBET_API_VERSION;
    else process.env.SXBET_API_VERSION = originalSxbetApiVersion;
  });

  it('never sends venue credential material to the Predictefy reads origin', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = exportPem(privateKey);
    const calls: Array<{ url: string; body?: string }> = [];
    const fn: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, body });
      if (url.startsWith(READS)) return ok([]);
      if (url === `${SXBET_API}/metadata`) return sxbetMetadata();
      if (url === `${SXBET_API}/orders/cancel/all`) return sxbetCancelResult();

      throw new Error(`unexpected request ${url}`);
    };
    const sdk = new Predictefy({
      apiKey: 'pk_reads',
      baseUrl: READS,
      fetch: fn,
      venueFetch: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem },
        hyperliquid: { address: HL_ADDRESS },
        polymarket: { address: POLY_ADDRESS },
        smarkets: { email: SMARKETS_EMAIL, password: SMARKETS_PASSWORD },
        myriad: {
          privateKey: MYRIAD_PRIVATE_KEY,
          apiKey: 'myriad-api-key',
          rpcUrl: 'https://bsc-rpc.example.test',
        },
        polymarketUs: { keyId: POLYMARKET_US_KEY_ID, secretKey: POLYMARKET_US_SECRET_KEY },
        limitless: {
          privateKey: LIMITLESS_PRIVATE_KEY,
          apiKey: 'limitless-api-key',
        },
        sxbet: {
          privateKey: SXBET_PRIVATE_KEY,
          apiKey: SXBET_API_KEY,
          rpcUrl: SXBET_RPC,
        },
      },
    });

    await sdk.accounts.sxbet.cancelAllOrders();
    const sxbetCall = calls.find((call) => call.url === `${SXBET_API}/orders/cancel/all`);
    const sxbetSignedArtifact = String(
      (JSON.parse(sxbetCall?.body ?? '{}') as { signature?: unknown }).signature ?? '',
    );
    await sdk.polymarket.fetchMarkets({ limit: 1 });

    const readsCalls = calls.filter((call) => call.url.startsWith(READS));
    const wire = JSON.stringify(readsCalls);
    const allWire = JSON.stringify(calls);
    expect(readsCalls).toHaveLength(1);
    expect(sxbetSignedArtifact.length).toBeGreaterThan(100);
    expect(sxbetCall?.url).toBe(`${SXBET_API}/orders/cancel/all`);
    expect(wire).not.toContain('kalshi-key-id');
    expect(wire).not.toContain(privateKeyPem);
    expect(wire).not.toContain(HL_ADDRESS);
    expect(wire).not.toContain(POLY_ADDRESS);
    expect(wire).not.toContain(SMARKETS_EMAIL);
    expect(wire).not.toContain(SMARKETS_PASSWORD);
    expect(wire).not.toContain(MYRIAD_PRIVATE_KEY);
    expect(wire).not.toContain('myriad-api-key');
    expect(wire).not.toContain('bsc-rpc.example.test');
    expect(wire).not.toContain(POLYMARKET_US_KEY_ID);
    expect(wire).not.toContain(POLYMARKET_US_SECRET_KEY);
    expect(wire).not.toContain(LIMITLESS_PRIVATE_KEY);
    expect(wire).not.toContain('limitless-api-key');
    expect(wire).not.toContain(SXBET_PRIVATE_KEY);
    expect(wire).not.toContain(SXBET_API_KEY);
    expect(wire).not.toContain(SXBET_RPC);
    expect(wire).not.toContain(sxbetSignedArtifact);
    expect(allWire).not.toContain(SXBET_PRIVATE_KEY);
    expect(allWire).not.toContain(SXBET_API_KEY);
    expect(allWire).not.toContain(SXBET_RPC);
  });
});

describe('hyperliquid account reader', () => {
  it('uses the remaining size when origSz is blank', async () => {
    const { fn } = fakeFetch(
      jsonResponse([{ oid: 4242, coin: '#70', side: 'B', limitPx: '0.44', sz: '2', origSz: '' }]),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { hyperliquid: { address: HL_ADDRESS } },
    });

    await expect(accounts.hyperliquid.fetchOpenOrders()).resolves.toMatchObject([
      { id: '4242', amount: 2, filled: 0, remaining: 2 },
    ]);
  });

  it('reads spendable HIP-4 collateral as spot USDC total minus hold', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ balances: [{ coin: 'USDC', total: '11.25', hold: '0.25' }] }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { hyperliquid: { address: HL_ADDRESS } },
    });

    await expect(accounts.hyperliquid.fetchSpotUsdcAvailable()).resolves.toBe(11);
    expect(JSON.parse(calls[0]!.body ?? '{}')).toEqual({
      type: 'spotClearinghouseState',
      user: HL_ADDRESS,
    });
  });

  it.each([
    ['string decimals', '11.25', '0.25', 11],
    ['numeric decimals', 11.25, 0.25, 11],
    ['large cancellation-prone decimals', '1000000000000.000001', '1000000000000', 0.000001],
  ])('parses %s with fixed-precision subtraction', async (_label, total, hold, expected) => {
    const { fn } = fakeFetch(jsonResponse({ balances: [{ coin: 'USDC', total, hold }] }));
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { hyperliquid: { address: HL_ADDRESS } },
    });

    await expect(accounts.hyperliquid.fetchSpotUsdcAvailable()).resolves.toBe(expected);
  });

  it.each([
    ['negative total', { balances: [{ coin: 'USDC', total: '-1', hold: '0' }] }],
    ['negative hold', { balances: [{ coin: 'USDC', total: '1', hold: '-0.1' }] }],
    ['hold above total', { balances: [{ coin: 'USDC', total: '1', hold: '1.1' }] }],
    ['empty total', { balances: [{ coin: 'USDC', total: '', hold: '0' }] }],
    ['empty hold', { balances: [{ coin: 'USDC', total: '1', hold: '' }] }],
    ['whitespace', { balances: [{ coin: 'USDC', total: ' 1', hold: '0' }] }],
    ['exponent notation', { balances: [{ coin: 'USDC', total: '1e3', hold: '0' }] }],
    ['hex notation', { balances: [{ coin: 'USDC', total: '0x10', hold: '0' }] }],
    ['leading zeroes', { balances: [{ coin: 'USDC', total: '01', hold: '0' }] }],
    ['non-array balances', { balances: {} }],
  ])('maps malformed spot balance shape %s to VENUE_INVALID_RESPONSE', async (_label, response) => {
    const { fn } = fakeFetch(jsonResponse(response));
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { hyperliquid: { address: HL_ADDRESS } },
    });

    await expect(accounts.hyperliquid.fetchSpotUsdcAvailable()).rejects.toMatchObject({
      code: 'VENUE_INVALID_RESPONSE',
      exchange: 'hyperliquid',
    });
  });

  it('uses the configured public address for balance, positions, and open orders', async () => {
    const clearinghouseState = {
      crossMarginSummary: { accountValue: '100.50', totalMarginUsed: '12.25' },
      assetPositions: [
        {
          position: {
            coin: '#70',
            szi: '3',
            entryPx: '0.42',
            unrealizedPnl: '1.5',
          },
        },
      ],
      time: 1_700_000_000_000,
    };
    const spotState = {
      balances: [{ coin: 'USDC', total: '20.50', hold: '1.25' }],
    };
    const openOrders = [
      {
        oid: 4242,
        coin: '#70',
        side: 'B',
        limitPx: '0.44',
        sz: '2',
        origSz: '5',
        timestamp: 1_700_000_000_001,
      },
    ];
    const { fn, calls } = fakeFetch(
      jsonResponse(clearinghouseState),
      jsonResponse(spotState),
      jsonResponse(clearinghouseState),
      jsonResponse(openOrders),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { hyperliquid: { address: HL_ADDRESS } },
    });

    const balances = await accounts.hyperliquid.fetchBalance();
    const positions = await accounts.hyperliquid.fetchPositions();
    const orders = await accounts.hyperliquid.fetchOpenOrders();

    expect(calls.map((call) => JSON.parse(call.body ?? '{}'))).toEqual([
      { type: 'clearinghouseState', user: HL_ADDRESS },
      { type: 'spotClearinghouseState', user: HL_ADDRESS },
      { type: 'clearinghouseState', user: HL_ADDRESS },
      { type: 'openOrders', user: HL_ADDRESS },
    ]);
    expect(calls.every((call) => call.url === 'https://api.hyperliquid.xyz/info')).toBe(true);
    expect(balances).toEqual([
      expect.objectContaining({ currency: 'USDC', total: 20.5, available: 19.25, locked: 1.25 }),
      expect.objectContaining({
        currency: 'USDC_PERP',
        total: 100.5,
        available: 88.25,
        locked: 12.25,
      }),
    ]);
    expect(positions).toEqual([
      expect.objectContaining({
        venue: 'hyperliquid',
        marketId: 'hl-outcome-7',
        outcomeId: '100000070',
        size: 3,
        entryPrice: 0.42,
        unrealizedPnl: 1.5,
      }),
    ]);
    expect(orders).toEqual([
      expect.objectContaining({
        venue: 'hyperliquid',
        id: '4242',
        marketId: 'hl-outcome-7',
        outcomeId: '100000070',
        side: 'buy',
        price: 0.44,
        amount: 5,
        filled: 3,
        remaining: 2,
      }),
    ]);
  });
});

describe('polymarket account reader', () => {
  it('uses public data-api address reads for positions and position value', async () => {
    // 2026-11-07: v2 envelopes and snake_case rows replace the retired v1 payloads.
    const { fn, calls } = fakeFetch(
      jsonResponse({
        data: [
          {
            condition_id: '0xcondition',
            token_id: 'token-1',
            outcome: 'YES',
            current_size: '12',
            avg_price: '0.33',
            current_price: '0.41',
            unrealized_pnl: '0.96',
            realized_pnl: '0.10',
          },
        ],
        pagination: { limit: 100, offset: 0, has_more: false, next_cursor: null },
      }),
      jsonResponse({ data: { proxy_wallet: POLY_ADDRESS, value: '4.92' } }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { polymarket: { address: POLY_ADDRESS } },
    });

    const positions = await accounts.polymarket.fetchPositions();
    const balances = await accounts.polymarket.fetchBalance();

    expect(parseUrl(calls[0]!.url).path).toBe('/v2/positions');
    expect(parseUrl(calls[0]!.url).params.get('user')).toBe(POLY_ADDRESS);
    expect(parseUrl(calls[0]!.url).params.get('limit')).toBe('100');
    expect(parseUrl(calls[0]!.url).params.get('filter_type')).toBe('TOKENS');
    expect(parseUrl(calls[0]!.url).params.get('filter_amount')).toBe('0');
    expect(parseUrl(calls[0]!.url).params.has('sizeThreshold')).toBe(false);
    expect(parseUrl(calls[1]!.url).path).toBe('/v2/value');
    expect(parseUrl(calls[1]!.url).params.get('user')).toBe(POLY_ADDRESS);
    expect(positions).toEqual([
      expect.objectContaining({
        venue: 'polymarket',
        marketId: '0xcondition',
        outcomeId: 'token-1',
        outcomeLabel: 'YES',
        size: 12,
        entryPrice: 0.33,
        currentPrice: 0.41,
        unrealizedPnl: 0.96,
        realizedPnl: 0.1,
      }),
    ]);
    expect(balances).toEqual([
      expect.objectContaining({
        venue: 'polymarket',
        currency: 'USDC_POSITIONS_VALUE',
        total: 4.92,
        available: 4.92,
        locked: 0,
        kind: 'positions_value',
      }),
    ]);
  });
});

describe('kalshi account reader', () => {
  it('signs portfolio reads with the user key in-process and returns fixture shapes', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { fn, calls } = fakeFetch(
      jsonResponse({ balance: 12345 }),
      jsonResponse({ orders: [{ order_id: 'ord-1' }] }),
      jsonResponse({ fills: [{ trade_id: 'fill-1' }] }),
      jsonResponse({ market_positions: [{ ticker: 'KXTEST', position: 2 }] }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      clock: () => 1_700_000_000_000,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem: exportPem(privateKey) },
      },
    });

    await expect(accounts.kalshi.fetchBalance()).resolves.toEqual({ balance: 12345 });
    await expect(accounts.kalshi.fetchOpenOrders()).resolves.toEqual({
      orders: [{ order_id: 'ord-1' }],
    });
    await expect(accounts.kalshi.fetchFills()).resolves.toEqual({
      fills: [{ trade_id: 'fill-1' }],
    });
    await expect(accounts.kalshi.fetchPositions()).resolves.toEqual({
      market_positions: [{ ticker: 'KXTEST', position: 2 }],
    });

    const signed = calls[0]!;
    expect(signed.url).toBe('https://external-api-read.kalshi.com/trade-api/v2/portfolio/balance');
    expect(signed.headers['KALSHI-ACCESS-KEY']).toBe('kalshi-key-id');
    expect(signed.headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1700000000000');
    expect(
      verify(
        'sha256',
        Buffer.from('1700000000000GET/trade-api/v2/portfolio/balance'),
        {
          key: publicKey,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(signed.headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'),
      ),
    ).toBe(true);
    expect(calls.map((call) => parseUrl(call.url).path)).toEqual([
      '/trade-api/v2/portfolio/balance',
      '/trade-api/v2/portfolio/orders',
      '/trade-api/v2/portfolio/fills',
      '/trade-api/v2/portfolio/positions',
    ]);
  });

  it('creates a signed V2 limit order with fixed-point values and a generated client id', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = exportPem(privateKey);
    const { fn, calls } = fakeFetch(
      jsonResponse({
        order_id: 'kalshi-order-1',
        fill_count: '0.00',
        remaining_count: '10.00',
        ts_ms: 1_700_000_000_001,
      }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem },
      },
    });

    const order = await accounts.kalshi.createOrder({
      marketId: 'KXTEST',
      outcomeId: 'yes',
      side: 'buy',
      type: 'limit',
      amount: 10,
      price: 0.56,
    });

    const call = calls[0]!;
    const body = JSON.parse(call.body ?? '{}') as Record<string, unknown>;
    expect(call.method).toBe('POST');
    expect(parseUrl(call.url).path).toBe('/trade-api/v2/portfolio/events/orders');
    expect(call.headers['KALSHI-ACCESS-KEY']).toBe('kalshi-key-id');
    expect(call.headers['KALSHI-ACCESS-SIGNATURE']).toBeTruthy();
    expect(call.headers['KALSHI-ACCESS-TIMESTAMP']).toBeTruthy();
    expect(body).toEqual({
      ticker: 'KXTEST',
      client_order_id: expect.any(String),
      side: 'bid',
      count: '10.00',
      price: '0.5600',
      time_in_force: 'good_till_canceled',
      self_trade_prevention_type: 'taker_at_cross',
    });
    expect(order).toEqual({
      orderId: 'kalshi-order-1',
      clientOrderId: body.client_order_id,
      fillCount: 0,
      remainingCount: 10,
      tsMs: 1_700_000_000_001,
    });
    const wire = `${call.url}\n${call.body}`;
    expect(wire).not.toContain('kalshi-key-id');
    expect(wire).not.toContain(privateKeyPem);
  });

  it('maps market orders to IOC at the stated price cap and rejects expiration before fetch', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = exportPem(privateKey);
    const { fn, calls } = fakeFetch(
      jsonResponse({
        order_id: 'kalshi-order-2',
        client_order_id: 'market-client-id',
        fill_count: '2.50',
        remaining_count: '0.00',
        average_fill_price: '0.5700',
        average_fee_paid: '0.0100',
        ts_ms: 1_700_000_000_002,
      }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem },
      },
    });

    await expect(
      accounts.kalshi.createOrder({
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'sell',
        type: 'market',
        amount: 2.5,
        price: 0.57,
        clientOrderId: 'market-client-id',
      }),
    ).resolves.toEqual({
      orderId: 'kalshi-order-2',
      clientOrderId: 'market-client-id',
      fillCount: 2.5,
      remainingCount: 0,
      averageFillPrice: 0.57,
      averageFeePaid: 0.01,
      tsMs: 1_700_000_000_002,
    });
    expect(JSON.parse(calls[0]!.body ?? '{}')).toEqual(
      expect.objectContaining({
        side: 'ask',
        price: '0.5700',
        time_in_force: 'immediate_or_cancel',
      }),
    );
    const wire = `${calls[0]!.url}\n${calls[0]!.body}`;
    expect(wire).not.toContain('kalshi-key-id');
    expect(wire).not.toContain(privateKeyPem);

    await expect(
      accounts.kalshi.createOrder({
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        type: 'market',
        amount: 1,
        price: 0.6,
        expiresAt: 1_800_000_000,
      }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('expiresAt'),
    });
    expect(calls).toHaveLength(1);
  });

  it('cancels through the V2 path and maps the reduced count', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = exportPem(privateKey);
    const { fn, calls } = fakeFetch(
      jsonResponse({
        order_id: 'kalshi/order 3',
        client_order_id: 'client-3',
        reduced_by: '4.25',
        ts_ms: 1_700_000_000_003,
      }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem },
      },
    });

    await expect(accounts.kalshi.cancelOrder('kalshi/order 3')).resolves.toEqual({
      orderId: 'kalshi/order 3',
      clientOrderId: 'client-3',
      reducedBy: 4.25,
    });
    expect(calls[0]!.method).toBe('DELETE');
    expect(parseUrl(calls[0]!.url).path).toBe(
      '/trade-api/v2/portfolio/events/orders/kalshi%2Forder%203',
    );
    const wire = `${calls[0]!.url}\n${calls[0]!.body}`;
    expect(wire).not.toContain('kalshi-key-id');
    expect(wire).not.toContain(privateKeyPem);
  });

  it('amends through the V2 path with the required post-amend price and total count', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = exportPem(privateKey);
    const { fn, calls } = fakeFetch(
      jsonResponse({
        order_id: 'kalshi-order-4',
        client_order_id: 'updated-client-4',
        remaining_count: '7.00',
        fill_count: '1.00',
        ts_ms: 1_700_000_000_004,
      }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem },
      },
    });

    await expect(
      accounts.kalshi.amendOrder('kalshi-order-4', {
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        price: 0.57,
        count: 8,
        clientOrderId: 'client-4',
        updatedClientOrderId: 'updated-client-4',
      }),
    ).resolves.toEqual({
      orderId: 'kalshi-order-4',
      clientOrderId: 'updated-client-4',
      fillCount: 1,
      remainingCount: 7,
      tsMs: 1_700_000_000_004,
    });
    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe(
      '/trade-api/v2/portfolio/events/orders/kalshi-order-4/amend',
    );
    expect(JSON.parse(calls[0]!.body ?? '{}')).toEqual({
      ticker: 'KXTEST',
      side: 'bid',
      price: '0.5700',
      count: '8.00',
      client_order_id: 'client-4',
      updated_client_order_id: 'updated-client-4',
    });
    const wire = `${calls[0]!.url}\n${calls[0]!.body}`;
    expect(wire).not.toContain('kalshi-key-id');
    expect(wire).not.toContain(privateKeyPem);
  });

  it('rejects invalid fixed-point inputs before making a venue request', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { fn, calls } = fakeFetch();
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem: exportPem(privateKey) },
      },
    });

    await expect(
      accounts.kalshi.createOrder({
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        type: 'limit',
        amount: 0,
        price: 0.5,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      accounts.kalshi.createOrder({
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: Number.NaN,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      accounts.kalshi.amendOrder('kalshi-order-5', {
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        price: 0.5,
        count: -1,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(calls).toHaveLength(0);
  });

  it('preserves Kalshi HTTP errors and wraps raw fetch failures', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { fn } = fakeFetch(
      jsonResponse({ code: 'invalid_order', message: 'price is off tick' }, { status: 400 }),
      new Error('raw socket failure'),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: {
        kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem: exportPem(privateKey) },
      },
    });
    const params = {
      marketId: 'KXTEST',
      outcomeId: 'yes' as const,
      side: 'buy' as const,
      type: 'limit' as const,
      amount: 1,
      price: 0.5,
    };

    await expect(accounts.kalshi.createOrder(params)).rejects.toMatchObject({
      status: 400,
      code: 'invalid_order',
      message: 'price is off tick',
    });
    await expect(accounts.kalshi.createOrder(params)).rejects.toMatchObject({
      status: 0,
      code: 'VENUE_NETWORK_ERROR',
      // The SDK generated the client order id here, so the text names it and refuses a blind retry.
      message: expect.stringContaining('Kalshi venue request failed'),
      retryable: false,
    });
  });

  it('uses the reader credential error pattern for Kalshi order writes', async () => {
    const accounts = createVenueAccountsClient();

    await expect(
      accounts.kalshi.createOrder({
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        type: 'limit',
        amount: 1,
        price: 0.5,
      }),
    ).rejects.toMatchObject({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: 'kalshi apiKeyId and privateKeyPem are required for this account read',
    });
  });
});

describe('fetchVenueJson error messages', () => {
  const URL_ = 'https://venue.example.test/orders';
  const text = (body: string, status = 400) =>
    new Response(body, { status, headers: { 'content-type': 'text/plain' } });

  async function rejection(response: Response): Promise<unknown> {
    const { fn } = fakeFetch(response);
    return fetchVenueJson(fn, URL_, { method: 'POST' }).then(
      () => {
        throw new Error('expected fetchVenueJson to reject');
      },
      (error: unknown) => error,
    );
  }

  it('surfaces the NestJS string message instead of the generic HTTP fallback', async () => {
    const error = await rejection(
      jsonResponse(
        { statusCode: 400, message: 'Invalid signature', error: 'Bad Request' },
        { status: 400 },
      ),
    );
    expect(error).toMatchObject({
      status: 400,
      code: 'VENUE_HTTP_ERROR',
      message: 'Invalid signature',
    });
  });

  it('joins a NestJS validation message array', async () => {
    const error = await rejection(
      jsonResponse({ message: ['field a', 'field b'] }, { status: 400 }),
    );
    expect(error).toMatchObject({ code: 'VENUE_HTTP_ERROR', message: 'field a; field b' });
  });

  it('surfaces a flat string error', async () => {
    const error = await rejection(jsonResponse({ error: 'insufficient balance' }, { status: 400 }));
    expect(error).toMatchObject({ code: 'VENUE_HTTP_ERROR', message: 'insufficient balance' });
  });

  it('keeps the nested error code and message', async () => {
    const error = await rejection(
      jsonResponse({ error: { code: 'BAD', message: 'nested msg' } }, { status: 400 }),
    );
    expect(error).toMatchObject({ code: 'BAD', message: 'nested msg' });
  });

  it('surfaces a detail string', async () => {
    const error = await rejection(jsonResponse({ detail: 'order not found' }, { status: 404 }));
    expect(error).toMatchObject({ code: 'VENUE_HTTP_ERROR', message: 'order not found' });
  });

  it('surfaces a trimmed plain-text body with collapsed whitespace', async () => {
    const error = await rejection(text('  market   closed\n\tfor trading  '));
    expect(error).toMatchObject({ code: 'VENUE_HTTP_ERROR', message: 'market closed for trading' });
  });

  it('bounds a long venue message to 300 characters', async () => {
    // Spaced words, because one unbroken 1000-char run is redacted as an opaque token.
    const error = (await rejection(text('market closed '.repeat(100)))) as { message: string };
    expect(error.message.length).toBeLessThanOrEqual(300);
    expect(error.message.startsWith('market closed market')).toBe(true);
    expect(error.message.endsWith('...')).toBe(true);
  });

  it('redacts a plain-text Authorization Bearer echo', async () => {
    const error = (await rejection(
      text('rejected request\nAuthorization: Bearer secret-tok\nretry later'),
    )) as { message: string };
    expect(error.message).not.toContain('secret-tok');
    expect(error.message).toContain('Authorization: (redacted)');
  });

  it('redacts a whole Digest Authorization header through end of line', async () => {
    const error = (await rejection(
      text('denied: Authorization: Digest realm="x [1]", username="alice", nonce="n-1"\nbye'),
    )) as { message: string };
    expect(error.message).not.toMatch(/alice|n-1|realm/);
    expect(error.message).toBe('denied: Authorization: (redacted) bye');
  });

  it('redacts an escape-aware JSON token echo', async () => {
    const error = (await rejection(
      jsonResponse({ message: '{"token":"ab\\"short-secret"} rejected' }, { status: 401 }),
    )) as { message: string };
    expect(error.message).not.toContain('short-secret');
    expect(error.message).toBe('{"token":(redacted)} rejected');
  });

  it('redacts a raw JSON body token echo', async () => {
    const error = (await rejection(text('{"token":"ab\\"short-secret"', 401))) as {
      message: string;
    };
    expect(error.message).not.toContain('short-secret');
  });

  it('keeps a 0x wallet address readable while redacting long opaque tokens', async () => {
    const wallet = `0x${'a'.repeat(40)}`;
    const error = (await rejection(text(`wallet ${wallet} key ${'Zx9'.repeat(12)} rejected`))) as {
      message: string;
    };
    expect(error.message).toBe(`wallet ${wallet} key (redacted) rejected`);
  });

  it('redacts hyphenated opaque credentials such as UUID API keys', async () => {
    const error = (await rejection(
      text('invalid API key 550e8400-e29b-41d4-a716-446655440000', 401),
    )) as { message: string };
    expect(error.message).not.toContain('550e8400');
    expect(error.message).toBe('invalid API key (redacted)');
  });

  it('skips an HTML error page and falls back to the HTTP status', async () => {
    const error = (await rejection(
      new Response(
        '<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body><h1>cloudflare</h1></body></html>',
        { status: 502, headers: { 'content-type': 'text/html' } },
      ),
    )) as { message: string };
    expect(error).toMatchObject({
      code: 'VENUE_HTTP_ERROR',
      message: 'venue request failed with HTTP 502',
    });
    expect(error.message).not.toContain('<');
  });

  it('keeps a plain reason that merely starts with a less-than sign', async () => {
    expect(await rejection(text('<5 shares is below the minimum'))).toMatchObject({
      message: '<5 shares is below the minimum',
    });
  });

  it('drops blank message array entries and falls through to detail', async () => {
    expect(
      await rejection(
        jsonResponse({ message: ['', ' '], detail: 'fallback detail' }, { status: 400 }),
      ),
    ).toMatchObject({ message: 'fallback detail' });
    expect(
      await rejection(jsonResponse({ message: [' field a ', '', 'field b'] }, { status: 400 })),
    ).toMatchObject({ message: 'field a; field b' });
  });

  it('falls back to the HTTP status when every message array entry is blank', async () => {
    expect(await rejection(jsonResponse({ message: ['', ' '] }, { status: 422 }))).toMatchObject({
      message: 'venue request failed with HTTP 422',
    });
  });

  it('falls back to the generic HTTP message for an empty or shapeless body', async () => {
    expect(await rejection(text('   ', 502))).toMatchObject({
      code: 'VENUE_HTTP_ERROR',
      message: 'venue request failed with HTTP 502',
    });
    expect(await rejection(jsonResponse({ error: 42 }, { status: 500 }))).toMatchObject({
      message: 'venue request failed with HTTP 500',
    });
  });

  it('still returns parsed JSON on success', async () => {
    const { fn } = fakeFetch(jsonResponse({ ok: 1 }));
    await expect(fetchVenueJson(fn, URL_, {})).resolves.toEqual({ ok: 1 });
  });
});
