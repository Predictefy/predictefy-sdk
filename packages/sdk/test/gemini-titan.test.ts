// gemini-titan.test.ts — client-side Gemini Titan trading and credential isolation.
import { describe, expect, it } from '@jest/globals';
import {
  NotSupportedError,
  Predictefy,
  buildGeminiRequestHeaders,
  createVenueAccountsClient,
} from '../src/index.js';
import type { GeminiTitanCreateOrderParams } from '../src/index.js';
import type { SdkVolumeObservation } from '../src/volume-observations.js';
import { SdkVolumeReporter } from '../src/volume-reporter.js';
import { geminiPlainDecimal } from '../src/venue-accounts/gemini-titan.js';
import { fakeFetch, jsonResponse, ok } from './helpers.js';

const READS = 'https://reads.example.test';
const API_KEY = 'gemini-test-key';
const API_SECRET = 'test-secret';
const FIXED_NONCE = 1_700_000_000_000;

const rawOrder = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  orderId: 4242,
  status: 'accepted',
  symbol: 'GEMI-TEST',
  side: 'buy',
  outcome: 'yes',
  orderType: 'limit',
  quantity: '3',
  filledQuantity: '1',
  remainingQuantity: '2',
  price: '0.42',
  createdAt: '2026-07-10T00:00:00.000Z',
  ...overrides,
});

function signedPayload(call: { headers: Record<string, string> }): Record<string, unknown> {
  return JSON.parse(
    Buffer.from(call.headers['X-GEMINI-PAYLOAD']!, 'base64').toString('utf8'),
  ) as Record<string, unknown>;
}

/** Cast-free narrowing for test assertions on decoded JSON arrays. */
function arrayOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array');
  return Array.from(value);
}

/** Call a client method with deliberately untyped input, so the runtime guard is under test. */
function callUntyped(target: object, method: string, arg: unknown): Promise<unknown> {
  return Promise.resolve(Reflect.apply(Reflect.get(target, method), target, [arg]));
}

function signedPayloadJson(call: { headers: Record<string, string> }): string {
  return Buffer.from(call.headers['X-GEMINI-PAYLOAD']!, 'base64').toString('utf8');
}

describe('Gemini Titan request signing', () => {
  it('matches a fixed base64 JSON and HMAC-SHA384 vector', () => {
    const payload = {
      request: '/v1/prediction-markets/order',
      nonce: FIXED_NONCE,
      symbol: 'GEMI-TEST',
      orderType: 'limit',
      side: 'buy',
      quantity: '3',
      price: '0.42',
      outcome: 'yes',
      timeInForce: 'good-til-cancel',
    };

    expect(
      buildGeminiRequestHeaders({
        credentials: { apiKey: API_KEY, apiSecret: API_SECRET },
        payload,
      }),
    ).toEqual({
      'Content-Type': 'text/plain',
      'Content-Length': '0',
      'X-GEMINI-APIKEY': API_KEY,
      'X-GEMINI-PAYLOAD':
        'eyJyZXF1ZXN0IjoiL3YxL3ByZWRpY3Rpb24tbWFya2V0cy9vcmRlciIsIm5vbmNlIjoxNzAwMDAwMDAwMDAwLCJzeW1ib2wiOiJHRU1JLVRFU1QiLCJvcmRlclR5cGUiOiJsaW1pdCIsInNpZGUiOiJidXkiLCJxdWFudGl0eSI6IjMiLCJwcmljZSI6IjAuNDIiLCJvdXRjb21lIjoieWVzIiwidGltZUluRm9yY2UiOiJnb29kLXRpbC1jYW5jZWwifQ==',
      'X-GEMINI-SIGNATURE':
        '4bca511c1922ac6a9c432d46c389f4d153047a7f071e1738f720c383e8e835b85f50b5bdf8165879f9db9efec9e1210b',
      'Cache-Control': 'no-cache',
    });
  });
});

describe('Gemini Titan trading client', () => {
  it('builds, signs, and submits createOrder venue-direct with a monotonic nonce', async () => {
    const { fn, calls } = fakeFetch(jsonResponse(rawOrder()), jsonResponse(rawOrder()));
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    });
    const params = {
      marketId: 'gemi-GEMI-TEST',
      outcomeId: 'GEMI:GEMI-TEST:yes',
      side: 'buy' as const,
      type: 'limit' as const,
      amount: 3,
      price: 0.42,
    };

    await expect(accounts.gemini.createOrder(params)).resolves.toEqual({
      id: '4242',
      marketId: 'gemi-GEMI-TEST',
      outcomeId: 'GEMI:GEMI-TEST:yes',
      side: 'buy',
      type: 'limit',
      price: 0.42,
      amount: 3,
      status: 'open',
      filled: 1,
      remaining: 2,
      timestamp: Date.parse('2026-07-10T00:00:00.000Z'),
    });
    await accounts.gemini.createOrder(params);

    expect(calls.map((call) => call.url)).toEqual([
      'https://api.gemini.com/v1/prediction-markets/order',
      'https://api.gemini.com/v1/prediction-markets/order',
    ]);
    expect(calls.every((call) => call.method === 'POST' && call.body === '')).toBe(true);
    expect(signedPayloadJson(calls[0]!)).toBe(
      '{"request":"/v1/prediction-markets/order","nonce":1700000000000,"symbol":"GEMI-TEST","orderType":"limit","side":"buy","quantity":"3","price":"0.42","outcome":"yes","timeInForce":"good-til-cancel"}',
    );
    expect(
      calls.map((call) =>
        JSON.parse(Buffer.from(call.headers['X-GEMINI-PAYLOAD']!, 'base64').toString('utf8')),
      ),
    ).toEqual([
      {
        request: '/v1/prediction-markets/order',
        nonce: FIXED_NONCE,
        symbol: 'GEMI-TEST',
        orderType: 'limit',
        side: 'buy',
        quantity: '3',
        price: '0.42',
        outcome: 'yes',
        timeInForce: 'good-til-cancel',
      },
      expect.objectContaining({ nonce: FIXED_NONCE + 1 }),
    ]);
  });

  it('sends the current second when the API key uses a time-based nonce', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse(rawOrder({ status: 'cancelled', filledQuantity: '0' })),
      jsonResponse(rawOrder({ status: 'cancelled', filledQuantity: '0' })),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE + 999,
      venueCredentials: {
        gemini: { apiKey: API_KEY, apiSecret: API_SECRET, nonceMode: 'timestamp' },
      },
    });
    await accounts.gemini.cancelOrder('4242');
    await accounts.gemini.cancelOrder('4242');
    expect(calls.map((call) => signedPayload(call).nonce)).toEqual([
      FIXED_NONCE / 1000,
      FIXED_NONCE / 1000,
    ]);
  });

  it('refuses an unknown nonce mode before it sends a request', async () => {
    for (const nonceMode of ['', 'seconds', null, 1]) {
      const { fn, calls } = fakeFetch();
      const accounts = createVenueAccountsClient({
        fetchImpl: fn,
        venueCredentials: {
          gemini: { apiKey: API_KEY, apiSecret: API_SECRET, nonceMode: nonceMode as 'timestamp' },
        },
      });
      await expect(accounts.gemini.cancelOrder('4242')).rejects.toThrow(
        "Gemini nonceMode must be 'incremental' or 'timestamp'",
      );
      expect(calls).toHaveLength(0);
    }
  });

  it('includes a master account inside the signed private payload', async () => {
    const { fn, calls } = fakeFetch(jsonResponse(rawOrder()));
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE,
      venueCredentials: {
        gemini: { apiKey: API_KEY, apiSecret: API_SECRET, account: 'primary' },
      },
    });

    await accounts.gemini.createOrder({
      marketId: 'gemi-GEMI-TEST',
      outcomeId: 'GEMI:GEMI-TEST:yes',
      side: 'buy',
      type: 'limit',
      amount: 3,
      price: 0.42,
    });

    expect(signedPayload(calls[0]!)).toEqual({
      request: '/v1/prediction-markets/order',
      nonce: FIXED_NONCE,
      account: 'primary',
      symbol: 'GEMI-TEST',
      orderType: 'limit',
      side: 'buy',
      quantity: '3',
      price: '0.42',
      outcome: 'yes',
      timeInForce: 'good-til-cancel',
    });
  });

  it('supports cancelOrder through Gemini Titan raw order cancellation', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse(rawOrder({ status: 'cancelled', filledQuantity: '0' })),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    });

    await expect(accounts.gemini.cancelOrder('4242')).resolves.toEqual(
      expect.objectContaining({ id: '4242', status: 'canceled' }),
    );
    expect(calls[0]!.url).toBe('https://api.gemini.com/v1/prediction-markets/order/cancel');
    expect(
      JSON.parse(Buffer.from(calls[0]!.headers['X-GEMINI-PAYLOAD']!, 'base64').toString('utf8')),
    ).toEqual({
      request: '/v1/prediction-markets/order/cancel',
      nonce: FIXED_NONCE,
      orderId: 4242,
    });
  });

  it('signs owner reads with documented filters and pagination in the payload', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({ orders: [rawOrder()], pagination: { limit: 2, offset: 4, count: 1 } }),
      jsonResponse({
        orders: [rawOrder({ status: 'filled' })],
        pagination: { limit: 3, offset: 6, count: 1 },
      }),
      jsonResponse({
        orders: [
          rawOrder({ status: 'filled', filledQuantity: '3' }),
          rawOrder({ orderId: 4243, status: 'cancelled', filledQuantity: '0' }),
        ],
        pagination: { limit: 4, offset: 8, count: 2 },
      }),
      jsonResponse({ positions: [{ symbol: 'GEMI-TEST' }], total: 12 }),
      jsonResponse({ positions: [{ instrumentSymbol: 'GEMI-TEST' }], total: 1 }),
    );
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    }).gemini;

    await expect(
      accounts.fetchOpenOrders('gemi-GEMI-TEST', { limit: 2, offset: 4 }),
    ).resolves.toMatchObject({ pagination: { limit: 2, offset: 4, count: 1 } });
    await accounts.fetchClosedOrders({ status: 'filled', limit: 3, offset: 6 });
    await expect(accounts.fetchMyTrades({ limit: 4, offset: 8 })).resolves.toMatchObject({
      orders: [expect.objectContaining({ orderId: 4242 })],
    });
    await accounts.fetchPositions({ eventTicker: 'TEST', limit: 5, offset: 10 });
    await accounts.fetchSettledPositions({ eventTicker: 'TEST', limit: 6, offset: 12 });

    expect(calls.map((call) => call.url)).toEqual([
      'https://api.gemini.com/v1/prediction-markets/orders/active',
      'https://api.gemini.com/v1/prediction-markets/orders/history',
      'https://api.gemini.com/v1/prediction-markets/orders/history',
      'https://api.gemini.com/v1/prediction-markets/positions',
      'https://api.gemini.com/v1/prediction-markets/positions/settled',
    ]);
    expect(calls.every((call) => call.method === 'POST' && call.body === '')).toBe(true);
    expect(calls.every((call) => call.headers['X-GEMINI-APIKEY'] === API_KEY)).toBe(true);
    expect(calls.map(signedPayload)).toEqual([
      {
        request: '/v1/prediction-markets/orders/active',
        nonce: FIXED_NONCE,
        limit: 2,
        offset: 4,
        symbol: 'GEMI-TEST',
      },
      {
        request: '/v1/prediction-markets/orders/history',
        nonce: FIXED_NONCE + 1,
        status: 'filled',
        limit: 3,
        offset: 6,
      },
      {
        request: '/v1/prediction-markets/orders/history',
        nonce: FIXED_NONCE + 2,
        limit: 4,
        offset: 8,
      },
      {
        request: '/v1/prediction-markets/positions',
        nonce: FIXED_NONCE + 3,
        eventTicker: 'TEST',
        limit: 5,
        offset: 10,
      },
      {
        request: '/v1/prediction-markets/positions/settled',
        nonce: FIXED_NONCE + 4,
        eventTicker: 'TEST',
        limit: 6,
        offset: 12,
      },
    ]);
  });

  it('combines active and historical orders for fetchAllOrders', async () => {
    const { fn, calls } = fakeFetch(
      jsonResponse({
        orders: [rawOrder({ orderId: 1, createdAt: '2026-07-10T00:00:00.000Z' })],
        pagination: { limit: 10, offset: 0, count: 1 },
      }),
      jsonResponse({
        orders: [rawOrder({ orderId: 2, status: 'filled', createdAt: '2026-07-11T00:00:00.000Z' })],
        pagination: { limit: 10, offset: 0, count: 1 },
      }),
    );
    const client = createVenueAccountsClient({
      fetchImpl: fn,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    }).gemini;

    await expect(client.fetchAllOrders({ limit: 10, offset: 0 })).resolves.toEqual([
      expect.objectContaining({ id: '2', status: 'filled' }),
      expect.objectContaining({ id: '1', status: 'open' }),
    ]);
    expect(calls.map((call) => call.url)).toEqual([
      'https://api.gemini.com/v1/prediction-markets/orders/active',
      'https://api.gemini.com/v1/prediction-markets/orders/history',
    ]);
  });

  it('keeps balance unsupported because no prediction-market cash endpoint is pinned', async () => {
    const accounts = createVenueAccountsClient({
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    });

    await expect(accounts.gemini.fetchBalance()).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
      exchange: 'gemini',
      message: expect.stringContaining('no Prediction Markets balance or cash endpoint'),
    });
  });
});

describe('Gemini Titan outcome-id forms', () => {
  const EVENT_TICKER = 'AFCCHAMP27';
  const SYMBOL = 'GEMI-TEST';
  // What the catalog, books and account normalizers all emit.
  const CANONICAL = `GEMI:${EVENT_TICKER}:${SYMBOL}:yes`;
  // The 3-part form this client used to require alone.
  const LEGACY = `GEMI:${SYMBOL}:yes`;

  const geminiAccounts = (fn: typeof fetch) =>
    createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    }).gemini;

  const orderParams = (outcomeId: string) => ({
    marketId: `gemi-${SYMBOL}`,
    outcomeId,
    side: 'buy' as const,
    type: 'limit' as const,
    amount: 3,
    price: 0.42,
  });

  it('routes the canonical 4-part id byte-identically to the legacy 3-part id', async () => {
    const canonical = fakeFetch(jsonResponse(rawOrder()));
    const legacy = fakeFetch(jsonResponse(rawOrder()));

    const fromCanonical = await geminiAccounts(canonical.fn).createOrder(orderParams(CANONICAL));
    const fromLegacy = await geminiAccounts(legacy.fn).createOrder(orderParams(LEGACY));

    // The event ticker is parsed past, so both forms sign the same symbol + outcome bytes —
    // identical payload means an identical HMAC, which pins the legacy path unchanged too.
    expect(canonical.calls[0]!.url).toBe(legacy.calls[0]!.url);
    expect(canonical.calls[0]!.headers).toEqual(legacy.calls[0]!.headers);
    expect(signedPayload(canonical.calls[0]!)).toEqual({
      request: '/v1/prediction-markets/order',
      nonce: FIXED_NONCE,
      symbol: SYMBOL,
      orderType: 'limit',
      side: 'buy',
      quantity: '3',
      price: '0.42',
      outcome: 'yes',
      timeInForce: 'good-til-cancel',
    });
    expect(fromCanonical).toEqual(fromLegacy);
  });

  it('accepts an outcome id read straight out of fetchMarket', async () => {
    const { fn, calls } = fakeFetch(
      ok({
        marketId: `gemi-${SYMBOL}`,
        outcomes: [{ outcomeId: CANONICAL, name: 'Yes' }],
      }),
      jsonResponse(rawOrder()),
    );
    const sdk = new Predictefy({
      apiKey: 'pk_reads',
      baseUrl: READS,
      fetch: fn,
      venueFetch: fn,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    });

    const market = await sdk.gemini.fetchMarket(`gemi-${SYMBOL}`);
    const outcomeId = market.outcomes[0]!.outcomeId;
    expect(outcomeId).toBe(CANONICAL);

    // The audit failure: this used to throw VENUE_OUTCOME_ID_INVALID on the SDK's own id.
    await expect(
      sdk.accounts.gemini.createOrder({ ...orderParams(outcomeId), marketId: market.marketId }),
    ).resolves.toMatchObject({ id: '4242', outcomeId: LEGACY });
    expect(signedPayload(calls[1]!)).toMatchObject({ symbol: SYMBOL, outcome: 'yes' });
  });

  it.each([
    ['a 2-part id', 'GEMI:yes'],
    ['a wrong prefix', `GEMINI:${EVENT_TICKER}:${SYMBOL}:yes`],
    ['a 5-part id', `GEMI:${EVENT_TICKER}:${SYMBOL}:yes:extra`],
    ['a junk side on the canonical form', `GEMI:${EVENT_TICKER}:${SYMBOL}:maybe`],
    ['a junk side on the legacy form', `GEMI:${SYMBOL}:maybe`],
    ['an uppercased side', `GEMI:${EVENT_TICKER}:${SYMBOL}:YES`],
    ['an empty instrument symbol', `GEMI:${EVENT_TICKER}::yes`],
  ])('still rejects %s before any venue call', async (_label, outcomeId) => {
    const { fn, calls } = fakeFetch();

    await expect(geminiAccounts(fn).createOrder(orderParams(outcomeId))).rejects.toMatchObject({
      code: 'VENUE_OUTCOME_ID_INVALID',
      exchange: 'gemini',
      retryable: false,
    });
    expect(calls).toHaveLength(0);
  });
});

describe('Gemini Titan credential isolation', () => {
  it('never sends credentials or signed artifacts to a Predictefy origin', async () => {
    const { fn, calls } = fakeFetch(
      ok([]),
      jsonResponse({ orders: [rawOrder()], pagination: { limit: 1, offset: 0, count: 1 } }),
    );
    const sdk = new Predictefy({
      apiKey: 'pk_reads',
      baseUrl: READS,
      fetch: fn,
      venueFetch: fn,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    });

    await sdk.gemini.fetchMarkets({ limit: 1 });
    await sdk.accounts.gemini.fetchOpenOrders(undefined, { limit: 1, offset: 0 });

    const predictefyCalls = calls.filter((call) => call.url.startsWith(READS));
    const predictefyWire = JSON.stringify(predictefyCalls);
    expect(predictefyCalls).toHaveLength(1);
    expect(predictefyWire).not.toContain(API_KEY);
    expect(predictefyWire).not.toContain(API_SECRET);
    expect(predictefyWire).not.toContain('X-GEMINI-PAYLOAD');
    expect(predictefyWire).not.toContain('X-GEMINI-SIGNATURE');

    const venueCall = calls.find((call) => call.url.startsWith('https://api.gemini.com'));
    expect(venueCall?.headers['X-GEMINI-APIKEY']).toBe(API_KEY);
    expect(JSON.stringify(calls)).not.toContain(API_SECRET);
  });
});

describe('Gemini Titan terms helpers', () => {
  const terms = {
    termsType: 'prediction-markets',
    version: 3,
    content: 'Terms body',
    updatedAt: '2026-11-01T00:00:00Z',
  };
  const client = (...queue: Parameters<typeof fakeFetch>) => {
    const { fn, calls } = fakeFetch(...queue);
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
    });
    return { gemini: accounts.gemini, calls };
  };

  it('fetchTerms sends a public GET with no auth headers', async () => {
    const { gemini, calls } = client(jsonResponse(terms));
    await expect(gemini.fetchTerms()).resolves.toEqual(terms);
    expect(calls[0]!.url).toBe('https://api.gemini.com/v1/prediction-markets/terms');
    expect(calls[0]!.method).toBe('GET');
    expect(Object.keys(calls[0]!.headers ?? {})).toHaveLength(0);
  });

  it('fetchTermsStatus sends a signed GET and handles accepted and null versions', async () => {
    const { gemini, calls } = client(
      jsonResponse({ hasAcceptedLatest: true, acceptedVersion: 3, latestVersion: 3 }),
      jsonResponse({ hasAcceptedLatest: false, acceptedVersion: null, latestVersion: 4 }),
      jsonResponse({ hasAcceptedLatest: false }),
    );
    await expect(gemini.fetchTermsStatus()).resolves.toEqual({
      hasAcceptedLatest: true,
      acceptedVersion: 3,
      latestVersion: 3,
    });
    await expect(gemini.fetchTermsStatus()).resolves.toEqual({
      hasAcceptedLatest: false,
      acceptedVersion: null,
      latestVersion: 4,
    });
    await expect(gemini.fetchTermsStatus()).resolves.toEqual({ hasAcceptedLatest: false });

    const call = calls[0]!;
    expect(call.url).toBe('https://api.gemini.com/v1/prediction-markets/terms/status');
    expect(call.method).toBe('GET');
    expect(call.headers['X-GEMINI-APIKEY']).toBe(API_KEY);
    expect(signedPayload(call)).toEqual({
      request: '/v1/prediction-markets/terms/status',
      nonce: FIXED_NONCE,
    });
    expect(call.headers['X-GEMINI-SIGNATURE']).toBe(
      buildGeminiRequestHeaders({
        credentials: { apiKey: API_KEY, apiSecret: API_SECRET },
        payload: signedPayload(call),
      })['X-GEMINI-SIGNATURE'],
    );
    expect(signedPayload(calls[1]!).nonce).toBe(FIXED_NONCE + 1);
  });

  it('acceptTerms sends a signed POST and returns success', async () => {
    const { gemini, calls } = client(jsonResponse({ success: true }));
    await expect(gemini.acceptTerms()).resolves.toEqual({ success: true });
    expect(calls[0]!.url).toBe('https://api.gemini.com/v1/prediction-markets/terms/accept');
    expect(calls[0]!.method).toBe('POST');
    expect(signedPayload(calls[0]!).request).toBe('/v1/prediction-markets/terms/accept');
  });

  it('fails closed on malformed bodies and non-2xx errors', async () => {
    const { gemini } = client(
      jsonResponse({ ...terms, version: '3' }),
      jsonResponse([]),
      jsonResponse({ hasAcceptedLatest: 'yes' }),
      jsonResponse({ hasAcceptedLatest: true, acceptedVersion: 1.5 }),
      jsonResponse({ success: 'true' }),
      jsonResponse({ error: { code: 'TermsNotFound', message: 'no terms' } }, { status: 404 }),
      jsonResponse({ ...terms, content: '' }),
      jsonResponse({ ...terms, content: '  \n\t ' }),
      jsonResponse({ ...terms, updatedAt: 'not-a-date' }),
      jsonResponse({ hasAcceptedLatest: true, acceptedVersion: 2, latestVersion: 3 }),
      jsonResponse({ hasAcceptedLatest: true, acceptedVersion: null, latestVersion: 3 }),
      jsonResponse({ hasAcceptedLatest: false, acceptedVersion: -1, latestVersion: 3 }),
    );
    await expect(gemini.fetchTerms()).rejects.toMatchObject({ code: 'VENUE_RESPONSE_INVALID' });
    await expect(gemini.fetchTerms()).rejects.toMatchObject({ code: 'VENUE_RESPONSE_INVALID' });
    await expect(gemini.fetchTermsStatus()).rejects.toMatchObject({
      code: 'VENUE_RESPONSE_INVALID',
    });
    await expect(gemini.fetchTermsStatus()).rejects.toMatchObject({
      code: 'VENUE_RESPONSE_INVALID',
    });
    await expect(gemini.acceptTerms()).rejects.toMatchObject({ code: 'VENUE_RESPONSE_INVALID' });
    await expect(gemini.fetchTerms()).rejects.toMatchObject({ status: 404 });
    for (let i = 0; i < 3; i += 1) {
      await expect(gemini.fetchTerms()).rejects.toMatchObject({ code: 'VENUE_RESPONSE_INVALID' });
    }
    for (let i = 0; i < 3; i += 1) {
      await expect(gemini.fetchTermsStatus()).rejects.toMatchObject({
        code: 'VENUE_RESPONSE_INVALID',
      });
    }
  });
});

// Board #92 slice 2: exact decimals, stop-limit, and 1-20 batch place/cancel. Wire shapes follow
// https://developer.gemini.com/specs/openapi/prediction-markets.yaml (placeOrder,
// placeOrderBatch, cancelOrderBatch), read 2026-12-08. No live venue call built these fixtures.
describe('Gemini Titan order types, decimals, and batches', () => {
  const ALIAS = 'acct_' + 'd'.repeat(32);
  class RecordingReporter extends SdkVolumeReporter {
    readonly reports: SdkVolumeObservation[] = [];
    override report(observation: SdkVolumeObservation): void {
      this.reports.push(observation);
    }
  }
  const client = (...queue: Parameters<typeof fakeFetch>) => {
    const { fn, calls } = fakeFetch(...queue);
    const reporter = new RecordingReporter({ baseUrl: READS });
    const accounts = createVenueAccountsClient({
      fetchImpl: fn,
      geminiClock: () => FIXED_NONCE,
      venueCredentials: { gemini: { apiKey: API_KEY, apiSecret: API_SECRET } },
      volumeReporter: reporter,
      volumeAccountAlias: ALIAS,
    });
    return { gemini: accounts.gemini, calls, reports: reporter.reports };
  };
  const order = (
    overrides: Partial<GeminiTitanCreateOrderParams> = {},
  ): GeminiTitanCreateOrderParams => ({
    marketId: 'gemi-GEMI-TEST',
    outcomeId: 'GEMI:GEMI-TEST:yes',
    side: 'buy',
    type: 'limit',
    amount: 3,
    price: 0.42,
    ...overrides,
  });
  const stopLimit = order({ type: 'stop-limit', price: 0.65, stopPrice: 0.6 });
  const sentOrder = (price: string, extra: Record<string, unknown> = {}) => ({
    symbol: 'GEMI-TEST',
    orderType: 'limit',
    side: 'buy',
    quantity: '3',
    price,
    outcome: 'yes',
    timeInForce: 'good-til-cancel',
    ...extra,
  });

  it('formats numbers as exact plain decimals, never scientific notation', () => {
    expect(geminiPlainDecimal(0.5)).toBe('0.5');
    expect(geminiPlainDecimal(0.125)).toBe('0.125');
    expect(geminiPlainDecimal(0.0001)).toBe('0.0001');
    expect(geminiPlainDecimal(1e-7)).toBe('0.0000001');
    expect(geminiPlainDecimal(1.25e-7)).toBe('0.000000125');
    expect(geminiPlainDecimal(1e21)).toBe('1000000000000000000000');
    expect(geminiPlainDecimal(1.5e21)).toBe('1500000000000000000000');
  });

  it('sends sub-cent prices and quantities exactly instead of rounding to cents', async () => {
    const prices = [0.001, 0.125, 0.0001, 1e-7, 0.5];
    const { gemini, calls } = client(...prices.map(() => jsonResponse(rawOrder())));
    for (const price of prices) await gemini.createOrder(order({ price }));
    expect(calls.map((call) => signedPayload(call).price)).toEqual([
      '0.001',
      '0.125',
      '0.0001',
      '0.0000001',
      '0.5',
    ]);
    const { gemini: g2, calls: c2 } = client(jsonResponse(rawOrder()));
    await g2.createOrder(order({ amount: 1e-7 }));
    expect(signedPayload(c2[0]!).quantity).toBe('0.0000001');
  });

  it.each([0, 1, 1.5, -0.1, Number.NaN, Infinity, -Infinity])(
    'refuses price %p before any HTTP call',
    async (price) => {
      const { gemini, calls } = client();
      await expect(gemini.createOrder(order({ price }))).rejects.toMatchObject({
        code: 'VENUE_ORDER_INVALID',
      });
      expect(calls).toHaveLength(0);
    },
  );

  it.each([0, -1, Number.NaN, Infinity])(
    'refuses amount %p before any HTTP call',
    async (amount) => {
      const { gemini, calls } = client();
      await expect(gemini.createOrder(order({ amount }))).rejects.toMatchObject({
        code: 'VENUE_ORDER_INVALID',
      });
      expect(calls).toHaveLength(0);
    },
  );

  it('places a stop-limit order with stopPrice between price and outcome', async () => {
    const { gemini, calls } = client(
      jsonResponse(rawOrder({ orderType: 'stop-limit', price: '0.65', stopPrice: '0.6' })),
    );
    await expect(gemini.createOrder(stopLimit)).resolves.toMatchObject({
      type: 'stop-limit',
      price: 0.65,
      stopPrice: 0.6,
    });
    expect(signedPayloadJson(calls[0]!)).toBe(
      '{"request":"/v1/prediction-markets/order","nonce":1700000000000,"symbol":"GEMI-TEST","orderType":"stop-limit","side":"buy","quantity":"3","price":"0.65","stopPrice":"0.6","outcome":"yes","timeInForce":"good-til-cancel"}',
    );
  });

  it.each<[string, Partial<GeminiTitanCreateOrderParams>]>([
    ['missing stopPrice', { type: 'stop-limit', price: 0.65 }],
    ['missing price', { type: 'stop-limit', price: undefined, stopPrice: 0.6 }],
    ['zero stopPrice', { type: 'stop-limit', price: 0.65, stopPrice: 0 }],
    ['stopPrice of 1', { type: 'stop-limit', price: 0.65, stopPrice: 1 }],
    ['NaN stopPrice', { type: 'stop-limit', price: 0.65, stopPrice: Number.NaN }],
    ['buy stop above price', { type: 'stop-limit', price: 0.6, stopPrice: 0.65 }],
    ['sell stop below price', { type: 'stop-limit', side: 'sell', price: 0.65, stopPrice: 0.6 }],
    ['stopPrice on a limit order', { type: 'limit', stopPrice: 0.6 }],
    ['stopPrice on a market order', { type: 'market', stopPrice: 0.6 }],
  ])('refuses %s before any HTTP call', async (_label, overrides) => {
    const { gemini, calls } = client();
    await expect(gemini.createOrder(order(overrides))).rejects.toMatchObject({
      code: 'VENUE_ORDER_INVALID',
    });
    expect(calls).toHaveLength(0);
  });

  it('places a 1-order batch and reports the accepted order', async () => {
    // A fresh order id: the volume reporter reports each placed order id once per process.
    const { gemini, calls, reports } = client(
      jsonResponse({ results: [{ order: rawOrder({ orderId: 7001 }) }] }),
    );
    const response = await gemini.batchCreateOrders([order()]);
    expect(response.results).toEqual([
      { ok: true, order: expect.objectContaining({ id: '7001', type: 'limit' }) },
    ]);
    expect(calls[0]!.url).toBe('https://api.gemini.com/v1/prediction-markets/order/batch');
    expect(signedPayload(calls[0]!)).toEqual({
      request: '/v1/prediction-markets/order/batch',
      nonce: FIXED_NONCE,
      orders: [sentOrder('0.42')],
    });
    expect(reports).toHaveLength(1);
  });

  it('places a 20-order batch with a stop-limit entry in request order', async () => {
    const orders = Array.from({ length: 20 }, (_, i) => (i === 7 ? stopLimit : order()));
    // Gemini may omit orderType on a receipt; the stop-limit entry keeps its submitted type.
    const results = orders.map((_, i) => ({
      order:
        i === 7
          ? rawOrder({ orderId: 5000 + i, orderType: undefined, price: '0.65', stopPrice: '0.6' })
          : rawOrder({ orderId: 5000 + i }),
    }));
    const { gemini, calls } = client(jsonResponse({ results }));
    const response = await gemini.batchCreateOrders(orders);
    expect(response.results).toHaveLength(20);
    expect(response.results[7]).toEqual({
      ok: true,
      order: expect.objectContaining({ type: 'stop-limit', price: 0.65, stopPrice: 0.6 }),
    });
    expect(response.results[0]).toEqual({
      ok: true,
      order: expect.objectContaining({ type: 'limit' }),
    });
    const sent = arrayOf(signedPayload(calls[0]!).orders);
    expect(sent).toHaveLength(20);
    expect(sent[7]).toEqual(sentOrder('0.65', { orderType: 'stop-limit', stopPrice: '0.6' }));
    expect(sent[0]).toEqual(sentOrder('0.42'));
  });

  it('keeps a partial batch partial: accepted and rejected entries stay distinct', async () => {
    const { gemini, reports } = client(
      jsonResponse({
        results: [
          { order: rawOrder({ orderId: 12345678901, status: 'open' }) },
          { error: 'InsufficientFunds', message: 'Insufficient funds' },
        ],
      }),
    );
    const response = await gemini.batchCreateOrders([order(), order({ side: 'sell' })]);
    expect(response.results).toEqual([
      { ok: true, order: expect.objectContaining({ id: '12345678901', status: 'open' }) },
      { ok: false, error: 'InsufficientFunds', message: 'Insufficient funds' },
    ]);
    expect(reports).toHaveLength(1);
  });

  it.each<[string, unknown[]]>([
    ['empty', []],
    ['oversized', Array.from({ length: 21 }, () => order())],
    ['an invalid item', [order(), order({ price: 2 })]],
    ['a stopPrice on a limit item', [order({ stopPrice: 0.3 })]],
    ['a stop-limit item without stopPrice', [order({ type: 'stop-limit' })]],
    ['a null item', [order(), null]],
    ['a sparse item', Object.assign(new Array<unknown>(3), { 0: order(), 2: order() })],
    ['a bad outcome id', [order({ outcomeId: 'GEMI:GEMI-TEST:maybe' })]],
  ])('refuses a batch with %s before any HTTP call', async (_label, orders) => {
    const { gemini, calls } = client();
    await expect(callUntyped(gemini, 'batchCreateOrders', orders)).rejects.toBeInstanceOf(Error);
    expect(calls).toHaveLength(0);
  });

  it.each<[string, unknown]>([
    ['no results', {}],
    ['fewer results than orders', { results: [] }],
    ['an entry with both order and error', { results: [{ order: rawOrder(), error: 'X' }] }],
    ['an entry with neither', { results: [{}] }],
    ['an order for another symbol', { results: [{ order: rawOrder({ symbol: 'GEMI-OTHER' }) }] }],
    ['an order with a bad id', { results: [{ order: rawOrder({ orderId: 'x' }) }] }],
  ])('fails closed on a batch response with %s and reports nothing', async (_label, body) => {
    const { gemini, reports } = client(jsonResponse(body));
    await expect(gemini.batchCreateOrders([order()])).rejects.toMatchObject({
      code: 'VENUE_RESPONSE_INVALID',
    });
    expect(reports).toHaveLength(0);
  });

  const no = order({ outcomeId: 'GEMI:GEMI-TEST:no' });
  const receipt = (overrides: Record<string, unknown>) => ({ order: rawOrder(overrides) });
  it.each<[string, GeminiTitanCreateOrderParams[], Record<string, unknown>[]]>([
    ['a junk-suffixed price', [order()], [receipt({ price: '0.42junk' })]],
    ['a padded price', [order()], [receipt({ price: ' 0.42' })]],
    ['a scientific price', [order()], [receipt({ price: '4.2e-1' })]],
    ['a numeric price', [order()], [receipt({ price: 0.42 })]],
    ['a price of 1', [order()], [receipt({ price: '1' })]],
    ['a price of 0', [order()], [receipt({ price: '0.0' })]],
    [
      'a junk-suffixed stopPrice',
      [stopLimit],
      [receipt({ orderType: 'stop-limit', price: '0.65', stopPrice: '0.35xyz' })],
    ],
    [
      'a stopPrice of 1',
      [stopLimit],
      [receipt({ orderType: 'stop-limit', price: '0.65', stopPrice: '1' })],
    ],
    ['a stopPrice on a limit receipt', [order()], [receipt({ stopPrice: '0.3' })]],
    [
      'an explicit limit type on a stop-limit request',
      [stopLimit],
      [receipt({ orderType: 'limit', price: '0.65', stopPrice: '0.6' })],
    ],
    [
      'an explicit stop-limit type on a limit request',
      [order()],
      [receipt({ orderType: 'stop-limit' })],
    ],
    [
      'swapped yes and no receipts on one symbol',
      [order(), no],
      [receipt({ orderId: 8001, outcome: 'no' }), receipt({ orderId: 8002, outcome: 'yes' })],
    ],
    ['a mismatched side', [order()], [receipt({ side: 'sell' })]],
    [
      'a duplicate order id across accepted entries',
      [order(), no],
      [receipt({ orderId: 8101 }), receipt({ orderId: 8101, outcome: 'no' })],
    ],
  ])(
    'fails closed on a batch receipt with %s and reports nothing',
    async (_label, orders, rows) => {
      const { gemini, reports } = client(jsonResponse({ results: rows }));
      await expect(gemini.batchCreateOrders(orders)).rejects.toMatchObject({
        code: 'VENUE_RESPONSE_INVALID',
      });
      expect(reports).toHaveLength(0);
    },
  );

  it('accepts yes and no receipts on one symbol when each matches its request', async () => {
    const { gemini } = client(
      jsonResponse({
        results: [receipt({ orderId: 8201 }), receipt({ orderId: 8202, outcome: 'no' })],
      }),
    );
    const response = await gemini.batchCreateOrders([order(), no]);
    expect(response.results).toEqual([
      { ok: true, order: expect.objectContaining({ id: '8201', outcomeId: 'GEMI:GEMI-TEST:yes' }) },
      { ok: true, order: expect.objectContaining({ id: '8202', outcomeId: 'GEMI:GEMI-TEST:no' }) },
    ]);
  });

  it('cancels a 1-id batch with numeric order ids', async () => {
    const { gemini, calls, reports } = client(
      jsonResponse({ results: [{ orderId: 4242, result: 'ok' }] }),
    );
    await expect(gemini.batchCancelOrders(['4242'])).resolves.toEqual({
      results: [{ orderId: '4242', ok: true }],
    });
    expect(calls[0]!.url).toBe('https://api.gemini.com/v1/prediction-markets/order/batch/cancel');
    expect(signedPayload(calls[0]!)).toEqual({
      request: '/v1/prediction-markets/order/batch/cancel',
      nonce: FIXED_NONCE,
      orderIds: [4242],
    });
    expect(reports).toHaveLength(1);
  });

  it('cancels a 20-id batch and keeps rejected and unanswered ids as failures', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(100 + i));
    // Reversed on purpose: entries are matched by order id, not by position.
    const results: Record<string, unknown>[] = ids
      .slice(1, 19)
      .reverse()
      .map((id) => ({ orderId: Number(id), result: 'ok' }));
    results.push({ orderId: 100, error: 'OrderNotFound', message: 'Order 100 not found' });
    const { gemini, calls } = client(jsonResponse({ results }));
    const response = await gemini.batchCancelOrders(ids);
    expect(signedPayload(calls[0]!).orderIds).toEqual(ids.map(Number));
    expect(response.results.map((result) => result.orderId)).toEqual(ids);
    expect(response.results[0]).toEqual({
      orderId: '100',
      ok: false,
      error: 'OrderNotFound',
      message: 'Order 100 not found',
    });
    expect(response.results.slice(1, 19).every((result) => result.ok)).toBe(true);
    expect(response.results[19]).toMatchObject({ orderId: '119', ok: false, error: 'Unconfirmed' });
  });

  it.each<[string, unknown[]]>([
    ['empty', []],
    ['oversized', Array.from({ length: 21 }, (_, i) => String(i + 1))],
    ['a blank id', ['1', '']],
    ['a whitespace id', [' 7']],
    ['a zero id', ['0']],
    ['a negative id', ['-4']],
    ['a decimal id', ['1.5']],
    ['an unsafe id', ['9007199254740993']],
    ['a numeric id', [42]],
    ['a null id', [null]],
    ['a duplicate id', ['5', '5']],
  ])('refuses a cancel batch with %s before any HTTP call', async (_label, ids) => {
    const { gemini, calls } = client();
    await expect(callUntyped(gemini, 'batchCancelOrders', ids)).rejects.toMatchObject({
      code: 'VENUE_ORDER_INVALID',
    });
    expect(calls).toHaveLength(0);
  });

  it.each<[string, unknown]>([
    ['no results', { ok: true }],
    ['an unknown id', { results: [{ orderId: 9, result: 'ok' }] }],
    ['a string id', { results: [{ orderId: '1', result: 'ok' }] }],
    [
      'a duplicated id',
      {
        results: [
          { orderId: 1, result: 'ok' },
          { orderId: 1, result: 'ok' },
        ],
      },
    ],
    ['an entry without result or error', { results: [{ orderId: 1 }] }],
  ])('fails closed on a cancel response with %s', async (_label, body) => {
    const { gemini, reports } = client(jsonResponse(body));
    await expect(gemini.batchCancelOrders(['1'])).rejects.toMatchObject({
      code: 'VENUE_RESPONSE_INVALID',
    });
    expect(reports).toHaveLength(0);
  });
});
