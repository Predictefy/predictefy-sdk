// myriad-order-book.test.ts — fixed EIP-712 vectors and venue-origin isolation.
import { describe, expect, it, jest } from '@jest/globals';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AbiCoder, Interface, TypedDataEncoder } from 'ethers';
import { MYRIAD_ORDER_DOMAIN } from '../src/venue-accounts/myriad.js';
import {
  MYRIAD_AUTH_CLOCK_WINDOW_SECONDS,
  MYRIAD_BNB_CHAIN_ID,
  MYRIAD_EXCHANGE_ADDRESS,
  NotSupportedError,
  UnauthorizedError,
  buildMyriadCanonicalRequest,
  buildMyriadOrder,
  buildMyriadRequestHeaders,
  createVenueAccountsClient,
  isMyriadTimestampWithinWindow,
  signMyriadOrder,
} from '../src/index.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TRADER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const API = 'https://myriad.example.test';
const RPC = 'https://bsc-rpc.example.test';
const COLLATERAL = '0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d';
const ORDER_HASH = '0x87460fdb96c46cc09194a91d81831f0ea87ba1c4cd6dacdd1c7415fbf816f73f';
const API_KEY = 'synthetic-myriad-key';
const API_SECRET = 'synthetic-myriad-secret-for-tests';
const manager = new Interface(['function getMarketCollateral(uint256) view returns (address)']);
const erc20 = new Interface(['function decimals() view returns (uint8)']);
const coder = AbiCoder.defaultAbiCoder();

interface AuthFixture {
  apiKey: string;
  apiSecret: string;
  vectors: Array<{
    timestampSeconds: number;
    method: string;
    pathWithQuery: string;
    rawBody: string;
    canonical: string;
    signature: string;
  }>;
}

const authFixture = JSON.parse(
  readFileSync(new URL('./fixtures/myriad-auth-signing.json', import.meta.url), 'utf8'),
) as AuthFixture;

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function successfulTradingFetch(
  calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [],
  placeResponse: () => Response = () =>
    json({ orderHash: ORDER_HASH, status: 'open', timeInForce: 'GTC' }),
): typeof fetch {
  return jest.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, headers: new Headers(init?.headers), body });

    if (url === `${API}/markets/42?trading_model=ob&network_id=56`) {
      return json({ id: 42, networkId: 56, tradingModel: 'ob' });
    }
    if (url === RPC) {
      const request = JSON.parse(body ?? '{}') as {
        id: number;
        method: string;
        params: unknown[];
      };
      if (request.method === 'eth_chainId') return json({ id: request.id, result: '0x38' });
      if (request.method === 'eth_call') {
        const call = request.params[0] as { to: string; data: string };
        if (call.data === manager.encodeFunctionData('getMarketCollateral', [42])) {
          return json({ id: request.id, result: coder.encode(['address'], [COLLATERAL]) });
        }
        expect(call.to).toBe(COLLATERAL);
        expect(call.data).toBe(erc20.encodeFunctionData('decimals'));
        return json({ id: request.id, result: coder.encode(['uint8'], [18]) });
      }
    }
    if (url === `${API}/orders` && method === 'POST') return placeResponse();
    throw new Error(`unexpected request: ${method} ${url}`);
  });
}

describe('Myriad fixed order vectors', () => {
  it('rejects near ticks, invalid sides and zero raw amounts', async () => {
    const args = {
      trader: TRADER,
      marketId: 42,
      outcomeId: 1,
      side: 'sell',
      amount: 1.25,
      amountDecimals: 18,
      price: 0.57,
      nonce: '7',
    } as const;
    expect(() => buildMyriadOrder({ ...args, price: 0.5700000000000001 })).toThrow();
    expect(() => buildMyriadOrder({ ...args, side: null as never })).toThrow();
    await expect(
      signMyriadOrder(PRIVATE_KEY, { ...buildMyriadOrder(args), amount: '0' }),
    ).rejects.toThrow();
  });

  it('builds the documented raw order and signs the BNB EIP-712 domain deterministically', async () => {
    const order = buildMyriadOrder({
      trader: TRADER,
      marketId: 42,
      outcomeId: 1,
      side: 'sell',
      amount: 1.25,
      amountDecimals: 18,
      price: 0.57,
      nonce: '7',
    });

    expect(order).toEqual({
      trader: TRADER,
      marketId: '42',
      outcomeId: 1,
      side: 1,
      amount: '1250000000000000000',
      price: '570000000000000000',
      minFillAmount: '0',
      nonce: '7',
      expiration: '0',
    });
    await expect(signMyriadOrder(PRIVATE_KEY, order)).resolves.toEqual({
      orderHash: '0x87460fdb96c46cc09194a91d81831f0ea87ba1c4cd6dacdd1c7415fbf816f73f',
      signature:
        '0x93e85ca3b375eb4537cd4e47ee2cfb773dfd86d1b22e53621418142332cceddc' +
        '7166ec76cb417d3f3cf872a620efa152771443fbf491c4014636bdd548fcdf841c',
    });
    expect(MYRIAD_BNB_CHAIN_ID).toBe(56);
    expect(MYRIAD_EXCHANGE_ADDRESS).toBe('0xa0b6f8ef8EdB64f395018D1933f2273Ce9f0f16A');
  });

  it('never encodes a missing side as a sell order', () => {
    expect(() =>
      buildMyriadOrder({
        trader: TRADER,
        marketId: 42,
        outcomeId: 1,
        side: undefined as never,
        amount: 1.25,
        amountDecimals: 18,
        price: 0.57,
        nonce: '7',
      }),
    ).toThrow(/side/);
  });

  it('enforces the token minimum unit instead of assuming one fixed decimal count', () => {
    expect(() =>
      buildMyriadOrder({
        trader: TRADER,
        marketId: 42,
        outcomeId: 0,
        side: 'buy',
        amount: 0.0000001,
        amountDecimals: 6,
        price: 0.5,
        nonce: '8',
      }),
    ).toThrow();
  });
});

describe('Myriad request authentication vectors', () => {
  it.each(authFixture.vectors)(
    'pins the canonical $method request and lowercase HMAC signature',
    ({ timestampSeconds, method, pathWithQuery, rawBody, canonical, signature }) => {
      expect(
        buildMyriadCanonicalRequest({ timestampSeconds, method, pathWithQuery, rawBody }),
      ).toBe(canonical);
      expect(
        buildMyriadRequestHeaders({
          credentials: {
            apiKey: authFixture.apiKey,
            apiSecret: authFixture.apiSecret,
          },
          timestampSeconds,
          method,
          pathWithQuery,
          ...(rawBody ? { rawBody } : {}),
        }),
      ).toMatchObject({
        'x-api-key': authFixture.apiKey,
        'x-api-timestamp': String(timestampSeconds),
        'x-api-signature': signature,
      });
      expect(
        buildMyriadRequestHeaders({
          credentials: {
            apiKey: authFixture.apiKey,
            apiSecret: authFixture.apiSecret,
          },
          timestampSeconds,
          method,
          pathWithQuery,
          ...(rawBody ? { rawBody } : {}),
        })['content-type'],
      ).toBe(rawBody ? 'application/json' : undefined);
    },
  );

  it('uses a bearer session without inventing HMAC headers', () => {
    const headers = buildMyriadRequestHeaders({
      credentials: { accessToken: 'synthetic-session-token' },
      method: 'GET',
      pathWithQuery: '/orders/0x1234',
    });

    expect(headers).toMatchObject({ authorization: 'Bearer synthetic-session-token' });
    expect(headers).not.toHaveProperty('x-api-key');
    expect(headers).not.toHaveProperty('x-api-timestamp');
    expect(headers).not.toHaveProperty('x-api-signature');
  });

  it('treats exactly 30 seconds as valid and rejects the next millisecond', () => {
    const timestampSeconds = 1_770_000_000;

    expect(MYRIAD_AUTH_CLOCK_WINDOW_SECONDS).toBe(30);
    expect(isMyriadTimestampWithinWindow(timestampSeconds, timestampSeconds * 1_000 + 30_000)).toBe(
      true,
    );
    expect(isMyriadTimestampWithinWindow(timestampSeconds, timestampSeconds * 1_000 - 30_000)).toBe(
      true,
    );
    expect(isMyriadTimestampWithinWindow(timestampSeconds, timestampSeconds * 1_000 + 30_001)).toBe(
      false,
    );
    expect(isMyriadTimestampWithinWindow(timestampSeconds, timestampSeconds * 1_000 - 30_001)).toBe(
      false,
    );
  });

  it('rejects the retired API-key-only shape with a typed auth error', () => {
    expect(() =>
      buildMyriadRequestHeaders({
        credentials: { apiKey: API_KEY },
        timestampSeconds: 1_770_000_000,
        method: 'POST',
        pathWithQuery: '/orders',
        rawBody: '{}',
      }),
    ).toThrow(
      expect.objectContaining({
        constructor: UnauthorizedError,
        code: 'VENUE_CREDENTIALS_INVALID',
      }),
    );
  });
});

describe('Myriad venue-direct trading', () => {
  it('resolves token decimals, signs locally, places, and cancels through Myriad only', async () => {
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

      if (url === `${API}/markets/42?trading_model=ob&network_id=56`) {
        return json({ id: 42, networkId: 56, tradingModel: 'ob' });
      }
      if (url === RPC) {
        const request = JSON.parse(body ?? '{}') as {
          id: number;
          method: string;
          params: unknown[];
        };
        if (request.method === 'eth_chainId') return json({ id: request.id, result: '0x38' });
        if (request.method === 'eth_call') {
          const call = request.params[0] as { to: string; data: string };
          if (call.data === manager.encodeFunctionData('getMarketCollateral', [42])) {
            return json({ id: request.id, result: coder.encode(['address'], [COLLATERAL]) });
          }
          expect(call.to).toBe(COLLATERAL);
          expect(call.data).toBe(erc20.encodeFunctionData('decimals'));
          return json({ id: request.id, result: coder.encode(['uint8'], [18]) });
        }
      }
      if (url === `${API}/orders` && method === 'POST') {
        return json({ orderHash: ORDER_HASH, status: 'open', timeInForce: 'GTC' });
      }
      if (url === `${API}/orders/${ORDER_HASH}` && method === 'DELETE') {
        return json({ orderHash: ORDER_HASH, status: 'cancelled' });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    });
    const accounts = createVenueAccountsClient({
      fetchImpl,
      myriadBaseUrl: API,
      clock: () => 1_700_000_000_000,
      venueCredentials: {
        myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY, apiSecret: API_SECRET, rpcUrl: RPC },
      },
    });

    const placed = await accounts.myriad.createOrder({
      marketId: '56:42',
      outcomeId: '56:42:1',
      side: 'sell',
      type: 'limit',
      amount: 1.25,
      price: 0.57,
      nonce: '7',
      clientOrderId: 'client-7',
    });
    const canceled = await accounts.myriad.cancelOrder(placed.id);
    const canonicalPlaced = await accounts.myriad.createOrder({
      marketId: 'myriad:ob:56:42',
      outcomeId: 'myriad:ob:56:42:1',
      side: 'sell',
      type: 'limit',
      amount: 1.25,
      price: 0.57,
      nonce: '7',
      clientOrderId: 'client-7',
    });

    expect(placed).toMatchObject({
      id: ORDER_HASH,
      marketId: '56:42',
      outcomeId: '56:42:1',
      side: 'sell',
      type: 'limit',
      price: 0.57,
      amount: 1.25,
      status: 'open',
      filled: 0,
      remaining: 1.25,
      timestamp: 1_700_000_000_000,
      chain: 'bsc',
    });
    expect(canceled).toMatchObject({ id: ORDER_HASH, status: 'canceled', remaining: 0 });
    expect(canonicalPlaced).toMatchObject({
      marketId: 'myriad:ob:56:42',
      outcomeId: 'myriad:ob:56:42:1',
      status: 'open',
    });

    const place = calls.find((call) => call.url === `${API}/orders` && call.method === 'POST')!;
    const cancel = calls.find((call) => call.method === 'DELETE')!;
    const marketRead = calls.find((call) => call.url.startsWith(`${API}/markets/`))!;
    const placedBody = JSON.parse(place.body ?? '{}') as Record<string, unknown>;
    expect(place.headers.get('x-api-key')).toBe(API_KEY);
    expect(place.headers.get('x-api-timestamp')).toBe('1700000000');
    expect(place.headers.get('x-api-signature')).toBe(
      createHmac('sha256', API_SECRET)
        .update(`1700000000.POST./orders.${place.body}`)
        .digest('hex'),
    );
    expect(cancel.headers.get('x-api-signature')).toBe(
      createHmac('sha256', API_SECRET)
        .update(`1700000000.DELETE./orders/${ORDER_HASH}.${cancel.body}`)
        .digest('hex'),
    );
    expect(marketRead.headers.has('x-api-key')).toBe(false);
    expect(marketRead.headers.has('authorization')).toBe(false);
    expect(place.redirect).toBe('error');
    expect(cancel.redirect).toBe('error');
    // The RPC lookups (chain id, collateral, decimals) refuse redirects too.
    const rpcCalls = calls.filter((call) => call.url === RPC);
    expect(rpcCalls.length).toBeGreaterThan(0);
    expect(rpcCalls.map((call) => call.redirect)).toEqual(rpcCalls.map(() => 'error'));
    expect(placedBody).toMatchObject({
      network_id: 56,
      time_in_force: 'GTC',
      client_order_id: 'client-7',
    });
    expect(placedBody.signature).toEqual(expect.stringMatching(/^0x[0-9a-f]{130}$/i));
    expect(JSON.parse(cancel.body ?? '{}')).toEqual({
      order: placedBody.order,
      signature: placedBody.signature,
      network_id: 56,
    });
    expect(calls.every((call) => call.url.startsWith(API) || call.url === RPC)).toBe(true);
  });

  it('uses an already-issued SIWE session only on private Myriad requests', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const accounts = createVenueAccountsClient({
      fetchImpl: successfulTradingFetch(calls),
      myriadBaseUrl: API,
      clock: () => 1_700_000_000_000,
      venueCredentials: {
        myriad: {
          privateKey: PRIVATE_KEY,
          accessToken: 'synthetic-session-token',
          rpcUrl: RPC,
        },
      },
    });

    await accounts.myriad.createOrder({
      marketId: 'myriad:ob:56:42',
      outcomeId: 'myriad:ob:56:42:1',
      side: 'sell',
      type: 'limit',
      amount: 1.25,
      price: 0.57,
      nonce: '7',
    });

    const place = calls.find((call) => call.url === `${API}/orders`)!;
    const marketRead = calls.find((call) => call.url.startsWith(`${API}/markets/`))!;
    expect(place.headers.get('authorization')).toBe('Bearer synthetic-session-token');
    expect(place.headers.has('x-api-key')).toBe(false);
    expect(place.headers.has('x-api-timestamp')).toBe(false);
    expect(place.headers.has('x-api-signature')).toBe(false);
    expect(marketRead.headers.has('authorization')).toBe(false);
  });

  it.each([
    {
      name: 'a retired bare-key response',
      response: () => json({ code: 'SIGNATURE_REQUIRED', message: API_SECRET }, 401),
      code: 'SIGNATURE_REQUIRED',
    },
    {
      name: 'an account without a SIWE-connected wallet',
      response: () => json({ code: 'NO_WALLET_CONNECTED', message: API_SECRET }, 409),
      code: 'NO_WALLET_CONNECTED',
    },
    {
      name: 'a server clock outside the HMAC window',
      response: () =>
        json({ code: 'SIGNATURE_REQUIRED', message: API_SECRET }, 401, {
          date: new Date(1_700_000_031_000).toUTCString(),
        }),
      code: 'MYRIAD_CLOCK_SKEW',
    },
  ])('returns a typed, redacted auth error for $name', async ({ response, code }) => {
    const accounts = createVenueAccountsClient({
      fetchImpl: successfulTradingFetch([], response),
      myriadBaseUrl: API,
      clock: () => 1_700_000_000_000,
      venueCredentials: {
        myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY, apiSecret: API_SECRET, rpcUrl: RPC },
      },
    });

    const rejected = accounts.myriad.createOrder({
      marketId: 'myriad:ob:56:42',
      outcomeId: 'myriad:ob:56:42:1',
      side: 'sell',
      type: 'limit',
      amount: 1.25,
      price: 0.57,
      nonce: '7',
    });
    await expect(rejected).rejects.toMatchObject({ constructor: UnauthorizedError, code });
    await expect(rejected).rejects.not.toHaveProperty(
      'message',
      expect.stringContaining(API_SECRET),
    );
  });

  // A non-2xx answer is raised by fetchVenueJson, a 2xx one by the JSON-RPC error branch.
  it.each([
    [200, 'VENUE_RPC_ERROR'],
    [429, 'VENUE_HTTP_ERROR'],
  ])('keeps the RPC key out of an RPC-authored HTTP %i error message', async (status, code) => {
    const rpcUrl = `${RPC}/v2/myriad-rpc-key`;
    const accounts = createVenueAccountsClient({
      fetchImpl: async (input) =>
        String(input) === rpcUrl
          ? Response.json({ error: { message: `quota exceeded for ${rpcUrl}` } }, { status })
          : json({ tradingModel: 'ob' }),
      myriadBaseUrl: API,
      venueCredentials: {
        myriad: { privateKey: PRIVATE_KEY, apiKey: API_KEY, apiSecret: API_SECRET, rpcUrl },
      },
    });

    await expect(
      accounts.myriad.createOrder({
        marketId: 'myriad:ob:56:42',
        outcomeId: 'myriad:ob:56:42:1',
        side: 'sell',
        type: 'limit',
        amount: 1.25,
        price: 0.57,
        nonce: '7',
      }),
    ).rejects.toMatchObject({
      code,
      message: 'quota exceeded for (redacted)',
    });
  });

  it('rejects unsafe or undocumented market-order mappings with typed errors', async () => {
    const accounts = createVenueAccountsClient({
      venueCredentials: { myriad: { privateKey: PRIVATE_KEY, rpcUrl: RPC } },
    });

    await expect(
      accounts.myriad.createOrder({
        marketId: '56:42',
        outcomeId: '56:42:0',
        side: 'buy',
        type: 'market',
        amount: 1,
      }),
    ).rejects.toBeInstanceOf(NotSupportedError);
    await expect(accounts.myriad.fetchClosedOrders()).rejects.toMatchObject({
      constructor: NotSupportedError,
      code: 'NOT_SUPPORTED',
    });
  });
});

interface DirectOrderParityField {
  name: string;
  type: string;
}

interface DirectOrderParityRawOrder {
  trader: string;
  marketId: string;
  outcomeId: 0 | 1;
  side: 0 | 1;
  amount: string;
  price: string;
  minFillAmount: string;
  nonce: string;
  expiration: string;
}

interface DirectOrderParityExpected {
  origin: string;
  method: string;
  path: string;
  orderHash?: string;
  headerNames: string[];
  signedHeaders: Record<string, string>;
  body: {
    order: DirectOrderParityRawOrder;
    signature: string;
    network_id: number;
    time_in_force?: string;
  };
}

interface DirectOrderParityPlaceCase {
  name: string;
  order: {
    id: string;
    marketId: string;
    outcomeId: string;
    side: 'buy' | 'sell';
    price: number;
    size: number;
  };
  salt: number;
  expected: DirectOrderParityExpected;
}

interface DirectOrderParityCancelCase {
  name: string;
  venueOrderId: string;
  expected: DirectOrderParityExpected;
}

interface DirectOrderParityFixture {
  venue: string;
  eip712: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: string;
    };
    primaryType: string;
    types: { Order: DirectOrderParityField[] };
  };
  throwawayPrivateKey: string;
  trader: string;
  credentials: { apiKey: string; apiSecret: string };
  nowMs: number;
  options: { collateralDecimals: number };
  cases: Array<DirectOrderParityPlaceCase | DirectOrderParityCancelCase>;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringField(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string') throw new Error(`Expected string for ${key}`);
  return value;
}

function readNumberField(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== 'number') throw new Error(`Expected number for ${key}`);
  return value;
}

function readBinaryDigit(obj: Record<string, unknown>, key: string): 0 | 1 {
  const value = obj[key];
  if (value !== 0 && value !== 1) throw new Error(`Expected 0 or 1 for ${key}`);
  return value;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] {
  const value = obj[key];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new Error(`Expected string[] for ${key}`);
  }
  return value;
}

function readStringMap(obj: Record<string, unknown>, key: string): Record<string, string> {
  const value = obj[key];
  if (!isObjectRecord(value)) throw new Error(`Expected object for ${key}`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') throw new Error(`Expected string value for ${key}.${k}`);
    out[k] = v;
  }
  return out;
}

function parseRawOrder(value: unknown): DirectOrderParityRawOrder {
  if (!isObjectRecord(value)) throw new Error('Expected raw order object');
  return {
    trader: readStringField(value, 'trader'),
    marketId: readStringField(value, 'marketId'),
    outcomeId: readBinaryDigit(value, 'outcomeId'),
    side: readBinaryDigit(value, 'side'),
    amount: readStringField(value, 'amount'),
    price: readStringField(value, 'price'),
    minFillAmount: readStringField(value, 'minFillAmount'),
    nonce: readStringField(value, 'nonce'),
    expiration: readStringField(value, 'expiration'),
  };
}

function parseParityExpected(value: unknown): DirectOrderParityExpected {
  if (!isObjectRecord(value)) throw new Error('Expected expected-request object');
  const body = value.body;
  if (!isObjectRecord(body)) throw new Error('Expected body object');
  const orderHash = value.orderHash;
  if (orderHash !== undefined && typeof orderHash !== 'string') {
    throw new Error('Expected string orderHash');
  }
  const timeInForce = body.time_in_force;
  if (timeInForce !== undefined && typeof timeInForce !== 'string') {
    throw new Error('Expected string time_in_force');
  }
  return {
    origin: readStringField(value, 'origin'),
    method: readStringField(value, 'method'),
    path: readStringField(value, 'path'),
    ...(orderHash === undefined ? {} : { orderHash }),
    headerNames: readStringArray(value, 'headerNames'),
    signedHeaders: readStringMap(value, 'signedHeaders'),
    body: {
      order: parseRawOrder(body.order),
      signature: readStringField(body, 'signature'),
      network_id: readNumberField(body, 'network_id'),
      ...(timeInForce === undefined ? {} : { time_in_force: timeInForce }),
    },
  };
}

function loadMyriadDirectOrderParityFixture(): DirectOrderParityFixture {
  const raw: unknown = JSON.parse(
    readFileSync(new URL('./fixtures/python-direct-orders/myriad.json', import.meta.url), 'utf8'),
  );
  if (!isObjectRecord(raw)) throw new Error('Invalid Myriad parity fixture root');
  const eip712 = raw.eip712;
  const credentials = raw.credentials;
  const options = raw.options;
  const cases = raw.cases;
  if (
    !isObjectRecord(eip712) ||
    !isObjectRecord(eip712.domain) ||
    !isObjectRecord(eip712.types) ||
    !Array.isArray(eip712.types.Order) ||
    !isObjectRecord(credentials) ||
    !isObjectRecord(options) ||
    !Array.isArray(cases)
  ) {
    throw new Error('Invalid Myriad parity fixture structure');
  }
  const orderFields: DirectOrderParityField[] = eip712.types.Order.map((field) => {
    if (!isObjectRecord(field)) throw new Error('Invalid EIP-712 field entry');
    return {
      name: readStringField(field, 'name'),
      type: readStringField(field, 'type'),
    };
  });
  const parsedCases: Array<DirectOrderParityPlaceCase | DirectOrderParityCancelCase> = cases.map(
    (entry) => {
      if (!isObjectRecord(entry)) throw new Error('Invalid parity case entry');
      const name = readStringField(entry, 'name');
      const expected = parseParityExpected(entry.expected);
      if ('order' in entry && entry.order !== undefined) {
        if (!isObjectRecord(entry.order)) throw new Error('Invalid case order');
        const side = readStringField(entry.order, 'side');
        if (side !== 'buy' && side !== 'sell') throw new Error(`Invalid side ${side}`);
        return {
          name,
          order: {
            id: readStringField(entry.order, 'id'),
            marketId: readStringField(entry.order, 'marketId'),
            outcomeId: readStringField(entry.order, 'outcomeId'),
            side,
            price: readNumberField(entry.order, 'price'),
            size: readNumberField(entry.order, 'size'),
          },
          salt: readNumberField(entry, 'salt'),
          expected,
        };
      }
      return {
        name,
        venueOrderId: readStringField(entry, 'venueOrderId'),
        expected,
      };
    },
  );
  return {
    venue: readStringField(raw, 'venue'),
    eip712: {
      domain: {
        name: readStringField(eip712.domain, 'name'),
        version: readStringField(eip712.domain, 'version'),
        chainId: readNumberField(eip712.domain, 'chainId'),
        verifyingContract: readStringField(eip712.domain, 'verifyingContract'),
      },
      primaryType: readStringField(eip712, 'primaryType'),
      types: { Order: orderFields },
    },
    throwawayPrivateKey: readStringField(raw, 'throwawayPrivateKey'),
    trader: readStringField(raw, 'trader'),
    credentials: {
      apiKey: readStringField(credentials, 'apiKey'),
      apiSecret: readStringField(credentials, 'apiSecret'),
    },
    nowMs: readNumberField(raw, 'nowMs'),
    options: {
      collateralDecimals: readNumberField(options, 'collateralDecimals'),
    },
    cases: parsedCases,
  };
}

describe('Myriad shared Python direct-order parity fixture', () => {
  const parityFixture = loadMyriadDirectOrderParityFixture();

  it('pins the exact EIP-712 domain, order payload, signature, and HMAC headers across place and cancel', async () => {
    expect(parityFixture.venue).toBe('myriad');
    expect(MYRIAD_ORDER_DOMAIN).toEqual(parityFixture.eip712.domain);
    expect(parityFixture.eip712.primaryType).toBe('Order');

    const timestampSeconds = Math.floor(parityFixture.nowMs / 1_000);
    const placeCases = parityFixture.cases.filter(
      (entry): entry is DirectOrderParityPlaceCase => 'order' in entry,
    );
    const cancelCases = parityFixture.cases.filter(
      (entry): entry is DirectOrderParityCancelCase => 'venueOrderId' in entry,
    );
    expect(placeCases.length).toBeGreaterThanOrEqual(2);
    expect(cancelCases.length).toBe(1);

    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const expectedOrderHashes = new Map<string, string>();
    for (const placeCase of placeCases) {
      const marketParts = placeCase.order.marketId.split(':');
      const outcomeParts = placeCase.order.outcomeId.split(':');
      const marketId = Number(marketParts[marketParts.length - 1]);
      const outcomeId = Number(outcomeParts[outcomeParts.length - 1]);
      const built = buildMyriadOrder({
        trader: parityFixture.trader,
        marketId,
        outcomeId,
        side: placeCase.order.side,
        amount: placeCase.order.size,
        amountDecimals: parityFixture.options.collateralDecimals,
        price: placeCase.order.price,
        nonce: String(placeCase.salt),
      });
      expect(built).toEqual(placeCase.expected.body.order);

      const typedHash = TypedDataEncoder.hash(
        parityFixture.eip712.domain,
        parityFixture.eip712.types,
        built,
      );
      const signed = await signMyriadOrder(parityFixture.throwawayPrivateKey, built);
      expect(typedHash).toBe(placeCase.expected.orderHash);
      expect(signed).toEqual({
        orderHash: placeCase.expected.orderHash,
        signature: placeCase.expected.body.signature,
      });

      const rawBody = JSON.stringify(placeCase.expected.body);
      const headers = buildMyriadRequestHeaders({
        credentials: parityFixture.credentials,
        method: placeCase.expected.method,
        pathWithQuery: placeCase.expected.path,
        rawBody,
        timestampSeconds,
      });
      expect(Object.keys(headers).sort()).toEqual(placeCase.expected.headerNames);
      expect({
        'x-api-key': headers['x-api-key'],
        'x-api-timestamp': headers['x-api-timestamp'],
        'x-api-signature': headers['x-api-signature'],
      }).toEqual(placeCase.expected.signedHeaders);
      expectedOrderHashes.set(rawBody, signed.orderHash);
    }

    const fetchImpl = jest.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, headers: new Headers(init?.headers), body });

      if (url === `${API}/markets/42?trading_model=ob&network_id=56`) {
        return json({ id: 42, networkId: 56, tradingModel: 'ob' });
      }
      if (url === RPC) {
        const parsedRpc: unknown = JSON.parse(body ?? '{}');
        if (!isObjectRecord(parsedRpc)) throw new Error('Invalid RPC body');
        const rpcId = readNumberField(parsedRpc, 'id');
        const rpcMethod = readStringField(parsedRpc, 'method');
        if (rpcMethod === 'eth_chainId') return json({ id: rpcId, result: '0x38' });
        if (rpcMethod === 'eth_call' && Array.isArray(parsedRpc.params)) {
          const callObj = parsedRpc.params[0];
          if (!isObjectRecord(callObj)) throw new Error('Invalid eth_call params');
          if (
            readStringField(callObj, 'data') ===
            manager.encodeFunctionData('getMarketCollateral', [42])
          ) {
            return json({ id: rpcId, result: coder.encode(['address'], [COLLATERAL]) });
          }
          return json({ id: rpcId, result: coder.encode(['uint8'], [18]) });
        }
      }
      if (url === `${API}/orders` && method === 'POST') {
        const hash = expectedOrderHashes.get(body ?? '');
        if (!hash) throw new Error(`unexpected POST body: ${body ?? ''}`);
        return json({ orderHash: hash, status: 'open', timeInForce: 'GTC' });
      }
      if (url.startsWith(`${API}/orders/`) && method === 'DELETE') {
        const orderHash = url.slice(`${API}/orders/`.length);
        return json({ orderHash, status: 'cancelled' });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    });

    const accounts = createVenueAccountsClient({
      fetchImpl,
      myriadBaseUrl: API,
      clock: () => parityFixture.nowMs,
      venueCredentials: {
        myriad: {
          privateKey: parityFixture.throwawayPrivateKey,
          apiKey: parityFixture.credentials.apiKey,
          apiSecret: parityFixture.credentials.apiSecret,
          rpcUrl: RPC,
        },
      },
    });

    for (const placeCase of placeCases) {
      const placed = await accounts.myriad.createOrder({
        marketId: placeCase.order.marketId,
        outcomeId: placeCase.order.outcomeId,
        side: placeCase.order.side,
        type: 'limit',
        amount: placeCase.order.size,
        price: placeCase.order.price,
        nonce: String(placeCase.salt),
      });
      expect(placed.id).toBe(placeCase.expected.orderHash);
    }

    const postCalls = calls.filter(
      (call) => call.url === `${API}/orders` && call.method === 'POST',
    );
    expect(postCalls).toHaveLength(placeCases.length);
    for (let i = 0; i < placeCases.length; i += 1) {
      const placeCase = placeCases[i]!;
      const captured = postCalls[i]!;
      expect(captured.body).toBe(JSON.stringify(placeCase.expected.body));
      expect([...captured.headers.keys()].sort()).toEqual(placeCase.expected.headerNames);
      expect({
        'x-api-key': captured.headers.get('x-api-key'),
        'x-api-timestamp': captured.headers.get('x-api-timestamp'),
        'x-api-signature': captured.headers.get('x-api-signature'),
      }).toEqual(placeCase.expected.signedHeaders);
    }

    const cancelCase = cancelCases[0]!;
    const canceled = await accounts.myriad.cancelOrder(cancelCase.venueOrderId);
    expect(canceled.status).toBe('canceled');
    const deleteCall = calls.find((call) => call.method === 'DELETE');
    expect(deleteCall).toBeDefined();
    expect(deleteCall?.url).toBe(`${API}${cancelCase.expected.path}`);
    expect(deleteCall?.body).toBe(JSON.stringify(cancelCase.expected.body));
    expect([...(deleteCall?.headers.keys() ?? [])].sort()).toEqual(cancelCase.expected.headerNames);
    expect({
      'x-api-key': deleteCall?.headers.get('x-api-key'),
      'x-api-timestamp': deleteCall?.headers.get('x-api-timestamp'),
      'x-api-signature': deleteCall?.headers.get('x-api-signature'),
    }).toEqual(cancelCase.expected.signedHeaders);
  });
});
