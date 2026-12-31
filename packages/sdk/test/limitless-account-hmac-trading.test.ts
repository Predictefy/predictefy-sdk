// limitless-account-hmac-trading.test.ts: verifies LimitlessAccountClient HMAC scoped-token
// authentication on createOrder() and cancelOrder(), legacy apiKey fallback, precedence, and
// fail-closed credential boundary checks with zero secret leakage.
import { createHmac } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import {
  NotSupportedError,
  PredictefyError,
  ValidationError,
  buildLimitlessRequestHeaders,
  createVenueAccountsClient,
} from '../src/index.js';
import type {
  LimitlessCreateOrderParams,
  LimitlessVenueCredentials,
} from '../src/venue-accounts/types.js';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const API = 'https://limitless.example.test';
const SLUG = 'doge-up-or-down-daily-1783612800';
const TOKEN_YES = '74342822607920627529671190134784974807193804148539661920621719393105547397621';
const TOKEN_NO = '11223344556677889900112233445566778899001122334455667788990011223344556677889';
const EXCHANGE = '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5';
const SALT = 1_700_000_000_000_000;
const ORDER_ID = 'limitless-order-hmac-123';
const SCOPED_KEY = 'lmts_scoped_key_canary_001';
const SCOPED_SECRET = Buffer.from('limitless-hmac-trading-secret-32b').toString('base64');
const LEGACY_API_KEY = 'legacy_static_api_key_canary_001';
const NOW_MS = Date.parse('2026-12-30T04:05:06.000Z');
const EXPECTED_TIMESTAMP = '2026-12-30T04:05:06.000Z';

interface CapturedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect?: RequestInit['redirect'];
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function computeExpectedHmac(
  secretBase64: string,
  method: string,
  path: string,
  body = '',
  timestamp = EXPECTED_TIMESTAMP,
): string {
  return createHmac('sha256', Buffer.from(secretBase64, 'base64'))
    .update(`${timestamp}\n${method.toUpperCase()}\n${path}\n${body}`)
    .digest('base64');
}

function createLimitlessMockFetch(calls: CapturedRequest[]): typeof fetch {
  return jest.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : '';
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
      const parsed: unknown = JSON.parse(body);
      const sig =
        parsed &&
        typeof parsed === 'object' &&
        'order' in parsed &&
        parsed.order &&
        typeof parsed.order === 'object' &&
        'signature' in parsed.order &&
        typeof parsed.order.signature === 'string'
          ? parsed.order.signature
          : undefined;
      return json({
        order: {
          id: ORDER_ID,
          status: 'LIVE',
          signature: sig,
          maker: OWNER,
          tokenId: TOKEN_YES,
          side: 'BUY',
        },
      });
    }
    if (url.startsWith(`${API}/orders/`) && method === 'DELETE') {
      return json({ message: 'Order canceled successfully' });
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  });
}

function makeOrderParams(): LimitlessCreateOrderParams {
  return {
    marketId: SLUG,
    outcomeId: TOKEN_YES,
    side: 'buy',
    type: 'limit',
    amount: 1.25,
    price: 0.57,
  };
}

describe('LimitlessAccountClient HMAC scoped-token trading', () => {
  it('signs createOrder() GET and POST requests with HMAC scoped tokens and omits x-api-key', async () => {
    const calls: CapturedRequest[] = [];
    const fetchImpl = createLimitlessMockFetch(calls);
    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      limitlessSalt: () => SALT,
      clock: () => NOW_MS,
      venueCredentials: {
        limitless: {
          privateKey: PRIVATE_KEY,
          scopedApiKey: SCOPED_KEY,
          scopedApiSecret: SCOPED_SECRET,
        },
      },
    });

    const placed = await accounts.limitless.createOrder(makeOrderParams());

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
      timestamp: NOW_MS,
      txHash: null,
      chain: 'base',
    });

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      `GET /markets/${SLUG}`,
      `GET /profiles/public/${OWNER}`,
      'POST /orders',
    ]);

    for (const call of calls) {
      const path = new URL(call.url).pathname;
      expect(call.redirect).toBe('error');
      expect(call.headers.get('x-api-key')).toBeNull();
      expect(call.headers.get('accept')).toBe('application/json');
      expect(call.headers.get('lmts-api-key')).toBe(SCOPED_KEY);
      expect(call.headers.get('lmts-timestamp')).toBe(EXPECTED_TIMESTAMP);
      expect(call.headers.get('lmts-signature')).toBe(
        computeExpectedHmac(SCOPED_SECRET, call.method, path, call.body),
      );
      expect({
        'lmts-api-key': call.headers.get('lmts-api-key'),
        'lmts-timestamp': call.headers.get('lmts-timestamp'),
        'lmts-signature': call.headers.get('lmts-signature'),
      }).toEqual(
        buildLimitlessRequestHeaders({
          credentials: { scopedApiKey: SCOPED_KEY, scopedApiSecret: SCOPED_SECRET },
          method: call.method,
          path,
          body: call.body,
          clock: () => NOW_MS,
        }),
      );
    }

    const postCall = calls[2]!;
    expect(postCall.headers.get('content-type')).toBe('application/json');
    expect(postCall.body.length).toBeGreaterThan(0);
    // Changing even one byte of the JSON body would produce a different signature.
    expect(postCall.headers.get('lmts-signature')).not.toBe(
      computeExpectedHmac(SCOPED_SECRET, 'POST', '/orders', ''),
    );
  });

  it('signs cancelOrder() with HMAC scoped tokens alone (no privateKey required) and empty body', async () => {
    const calls: CapturedRequest[] = [];
    const fetchImpl = createLimitlessMockFetch(calls);
    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      clock: () => NOW_MS,
      venueCredentials: {
        limitless: {
          scopedApiKey: SCOPED_KEY,
          scopedApiSecret: SCOPED_SECRET,
        },
      },
    });

    const canceled = await accounts.limitless.cancelOrder(ORDER_ID);
    expect(canceled).toMatchObject({
      id: ORDER_ID,
      status: 'canceled',
      remaining: 0,
      timestamp: NOW_MS,
      chain: 'base',
    });

    // Also verify URL-encoded order ids sign the exact encoded request path.
    const specialId = 'order/with space';
    const canceledSpecial = await accounts.limitless.cancelOrder(specialId);
    expect(canceledSpecial.id).toBe(specialId);

    expect(calls).toHaveLength(2);
    for (const [idx, expectedPath] of [
      `/orders/${ORDER_ID}`,
      `/orders/${encodeURIComponent(specialId)}`,
    ].entries()) {
      const call = calls[idx]!;
      expect(call.method).toBe('DELETE');
      expect(new URL(call.url).pathname).toBe(expectedPath);
      expect(call.body).toBe('');
      expect(call.redirect).toBe('error');
      expect(call.headers.get('x-api-key')).toBeNull();
      expect(call.headers.get('lmts-api-key')).toBe(SCOPED_KEY);
      expect(call.headers.get('lmts-timestamp')).toBe(EXPECTED_TIMESTAMP);
      expect(call.headers.get('lmts-signature')).toBe(
        computeExpectedHmac(SCOPED_SECRET, 'DELETE', expectedPath, ''),
      );
    }
  });

  it('prefers HMAC scoped tokens over legacy apiKey when both are configured and never sends x-api-key', async () => {
    const calls: CapturedRequest[] = [];
    const fetchImpl = createLimitlessMockFetch(calls);
    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      limitlessSalt: () => SALT,
      clock: () => NOW_MS,
      venueCredentials: {
        limitless: {
          privateKey: PRIVATE_KEY,
          apiKey: LEGACY_API_KEY,
          scopedApiKey: SCOPED_KEY,
          scopedApiSecret: SCOPED_SECRET,
        },
      },
    });

    const placed = await accounts.limitless.createOrder(makeOrderParams());
    await accounts.limitless.cancelOrder(placed.id);

    expect(calls).toHaveLength(4);
    for (const call of calls) {
      const path = new URL(call.url).pathname;
      expect(call.headers.get('x-api-key')).toBeNull();
      expect(call.headers.get('lmts-api-key')).toBe(SCOPED_KEY);
      expect(call.headers.get('lmts-timestamp')).toBe(EXPECTED_TIMESTAMP);
      expect(call.headers.get('lmts-signature')).toBe(
        computeExpectedHmac(SCOPED_SECRET, call.method, path, call.body),
      );
    }
  });

  it('preserves backwards-compatible legacy apiKey (x-api-key) fallback for createOrder() and cancelOrder()', async () => {
    const calls: CapturedRequest[] = [];
    const fetchImpl = createLimitlessMockFetch(calls);
    const accounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      limitlessSalt: () => SALT,
      clock: () => NOW_MS,
      venueCredentials: {
        limitless: {
          privateKey: PRIVATE_KEY,
          apiKey: LEGACY_API_KEY,
        },
      },
    });

    const placed = await accounts.limitless.createOrder(makeOrderParams());
    await accounts.limitless.cancelOrder(placed.id);

    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.headers.get('x-api-key')).toBe(LEGACY_API_KEY);
      expect(call.headers.get('lmts-api-key')).toBeNull();
      expect(call.headers.get('lmts-timestamp')).toBeNull();
      expect(call.headers.get('lmts-signature')).toBeNull();
    }

    // cancelOrder() with legacy apiKey alone (no privateKey) also works cleanly.
    const cancelOnlyCalls: CapturedRequest[] = [];
    const cancelOnlyAccounts = createVenueAccountsClient({
      fetchImpl: createLimitlessMockFetch(cancelOnlyCalls),
      limitlessBaseUrl: API,
      clock: () => NOW_MS,
      venueCredentials: { limitless: { apiKey: LEGACY_API_KEY } },
    });
    await cancelOnlyAccounts.limitless.cancelOrder(ORDER_ID);
    expect(cancelOnlyCalls).toHaveLength(1);
    expect(cancelOnlyCalls[0]!.headers.get('x-api-key')).toBe(LEGACY_API_KEY);
    expect(cancelOnlyCalls[0]!.headers.get('lmts-api-key')).toBeNull();
  });

  it('recomputes trading HMAC signatures when scopedApiSecret rotates in place', async () => {
    const rotatedSecret = Buffer.from('rotated-limitless-trading-secret').toString('base64');
    const credentials: LimitlessVenueCredentials = {
      scopedApiKey: SCOPED_KEY,
      scopedApiSecret: SCOPED_SECRET,
    };
    const calls: CapturedRequest[] = [];
    const accounts = createVenueAccountsClient({
      fetchImpl: createLimitlessMockFetch(calls),
      limitlessBaseUrl: API,
      clock: () => NOW_MS,
      venueCredentials: { limitless: credentials },
    });

    await accounts.limitless.cancelOrder(ORDER_ID);
    credentials.scopedApiSecret = rotatedSecret;
    await accounts.limitless.cancelOrder(ORDER_ID);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers.get('lmts-signature')).toBe(
      computeExpectedHmac(SCOPED_SECRET, 'DELETE', `/orders/${ORDER_ID}`, ''),
    );
    expect(calls[1]!.headers.get('lmts-signature')).toBe(
      computeExpectedHmac(rotatedSecret, 'DELETE', `/orders/${ORDER_ID}`, ''),
    );
    expect(calls[1]!.headers.get('lmts-signature')).not.toBe(
      calls[0]!.headers.get('lmts-signature'),
    );
  });

  it('rejects mismatched privateKey and walletAddress on cancelOrder() while allowing token-only cancellation', async () => {
    const mismatchedWallet = '0x000000000000000000000000000000000000dEaD';
    const fetchImpl = jest.fn<typeof fetch>();
    const mismatchedCases: LimitlessVenueCredentials[] = [
      {
        privateKey: PRIVATE_KEY,
        walletAddress: mismatchedWallet,
        scopedApiKey: SCOPED_KEY,
        scopedApiSecret: SCOPED_SECRET,
      },
      {
        privateKey: PRIVATE_KEY,
        walletAddress: mismatchedWallet,
        apiKey: LEGACY_API_KEY,
      },
    ];

    for (const creds of mismatchedCases) {
      const accounts = createVenueAccountsClient({
        fetchImpl,
        limitlessBaseUrl: API,
        venueCredentials: { limitless: creds },
      });
      await accounts.limitless.cancelOrder(ORDER_ID).then(
        () => {
          throw new Error('expected cancelOrder with mismatched walletAddress to fail closed');
        },
        (err: unknown) => {
          expect(err).toBeInstanceOf(NotSupportedError);
          expect(err).toMatchObject({ code: 'NOT_SUPPORTED' });
          const text = err instanceof Error ? `${err.name} ${err.message} ${err.stack ?? ''}` : '';
          expect(text).not.toContain(PRIVATE_KEY);
          expect(text).not.toContain(SCOPED_SECRET);
        },
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    // Matching privateKey + walletAddress and token-only (omitted privateKey) both succeed.
    const calls: CapturedRequest[] = [];
    const okAccounts = createVenueAccountsClient({
      fetchImpl: createLimitlessMockFetch(calls),
      limitlessBaseUrl: API,
      clock: () => NOW_MS,
      venueCredentials: {
        limitless: {
          privateKey: PRIVATE_KEY,
          walletAddress: OWNER.toLowerCase(),
          scopedApiKey: SCOPED_KEY,
          scopedApiSecret: SCOPED_SECRET,
        },
      },
    });
    await expect(okAccounts.limitless.cancelOrder(ORDER_ID)).resolves.toMatchObject({
      id: ORDER_ID,
      status: 'canceled',
    });

    const tokenOnlyAccounts = createVenueAccountsClient({
      fetchImpl: createLimitlessMockFetch(calls),
      limitlessBaseUrl: API,
      clock: () => NOW_MS,
      venueCredentials: {
        limitless: {
          walletAddress: mismatchedWallet,
          scopedApiKey: SCOPED_KEY,
          scopedApiSecret: SCOPED_SECRET,
        },
      },
    });
    await expect(tokenOnlyAccounts.limitless.cancelOrder(ORDER_ID)).resolves.toMatchObject({
      id: ORDER_ID,
      status: 'canceled',
    });
    expect(calls).toHaveLength(2);
  });

  it('fails closed on incomplete, missing, or malformed credentials with zero secret leakage', async () => {
    const fetchImpl = jest.fn<typeof fetch>();
    const secretCanaries = [
      PRIVATE_KEY,
      SCOPED_KEY,
      SCOPED_SECRET,
      LEGACY_API_KEY,
      'not!valid!base64!canary',
      'YWJjZ=',
      'AB==',
      'header-inject-canary\r\nX-Evil: 1',
    ];

    const assertNoLeakAndCode = (
      err: unknown,
      expectedCtor: typeof PredictefyError | typeof ValidationError,
      expectedCode: string,
    ) => {
      expect(err).toBeInstanceOf(expectedCtor);
      expect(err).toMatchObject({ code: expectedCode });
      const text = err instanceof Error ? `${err.name} ${err.message} ${err.stack ?? ''}` : '';
      for (const canary of secretCanaries) {
        expect(text).not.toContain(canary);
      }
    };

    const incompleteScopedCases: LimitlessVenueCredentials[] = [
      { privateKey: PRIVATE_KEY, scopedApiKey: SCOPED_KEY },
      { privateKey: PRIVATE_KEY, scopedApiSecret: SCOPED_SECRET },
      // Even when legacy apiKey is present, partial scoped credentials must fail closed.
      { privateKey: PRIVATE_KEY, scopedApiKey: SCOPED_KEY, apiKey: LEGACY_API_KEY },
      { privateKey: PRIVATE_KEY, scopedApiSecret: SCOPED_SECRET, apiKey: LEGACY_API_KEY },
      { privateKey: PRIVATE_KEY, scopedApiKey: '   ', scopedApiSecret: SCOPED_SECRET },
      { privateKey: PRIVATE_KEY, scopedApiKey: SCOPED_KEY, scopedApiSecret: '' },
      { privateKey: PRIVATE_KEY, scopedApiKey: '', scopedApiSecret: '' },
      // Missing both auth methods.
      {},
      { privateKey: PRIVATE_KEY },
      { privateKey: PRIVATE_KEY, apiKey: '   ' },
    ];

    for (const creds of incompleteScopedCases) {
      const accounts = createVenueAccountsClient({
        fetchImpl,
        limitlessBaseUrl: API,
        venueCredentials: { limitless: creds },
      });
      await accounts.limitless.createOrder(makeOrderParams()).then(
        () => {
          throw new Error('expected createOrder to fail closed');
        },
        (err: unknown) => assertNoLeakAndCode(err, PredictefyError, 'VENUE_CREDENTIALS_REQUIRED'),
      );
      await accounts.limitless.cancelOrder(ORDER_ID).then(
        () => {
          throw new Error('expected cancelOrder to fail closed');
        },
        (err: unknown) => assertNoLeakAndCode(err, PredictefyError, 'VENUE_CREDENTIALS_REQUIRED'),
      );
    }

    // createOrder() with scoped token but missing or blank privateKey fails closed.
    for (const missingPk of [undefined, '', '   ']) {
      const accounts = createVenueAccountsClient({
        fetchImpl,
        limitlessBaseUrl: API,
        venueCredentials: {
          limitless: {
            privateKey: missingPk,
            scopedApiKey: SCOPED_KEY,
            scopedApiSecret: SCOPED_SECRET,
          },
        },
      });
      await accounts.limitless.createOrder(makeOrderParams()).then(
        () => {
          throw new Error('expected createOrder without privateKey to fail closed');
        },
        (err: unknown) => assertNoLeakAndCode(err, PredictefyError, 'VENUE_CREDENTIALS_REQUIRED'),
      );
    }

    // Malformed scoped secrets or header-injectable keys fail closed with ValidationError.
    const malformedCases: LimitlessVenueCredentials[] = [
      {
        privateKey: PRIVATE_KEY,
        scopedApiKey: SCOPED_KEY,
        scopedApiSecret: 'not!valid!base64!canary',
      },
      {
        privateKey: PRIVATE_KEY,
        scopedApiKey: SCOPED_KEY,
        scopedApiSecret: 'YWJjZ=',
      },
      {
        privateKey: PRIVATE_KEY,
        scopedApiKey: SCOPED_KEY,
        scopedApiSecret: 'AB==',
      },
      {
        privateKey: PRIVATE_KEY,
        scopedApiKey: SCOPED_KEY,
        scopedApiSecret: '==',
      },
      {
        privateKey: PRIVATE_KEY,
        scopedApiKey: SCOPED_KEY,
        scopedApiSecret: 'A'.repeat(1028),
      },
      {
        privateKey: PRIVATE_KEY,
        scopedApiKey: 'header-inject-canary\r\nX-Evil: 1',
        scopedApiSecret: SCOPED_SECRET,
      },
      {
        privateKey: PRIVATE_KEY,
        apiKey: 'header-inject-canary\r\nX-Evil: 1',
      },
    ];

    for (const creds of malformedCases) {
      const accounts = createVenueAccountsClient({
        fetchImpl,
        limitlessBaseUrl: API,
        venueCredentials: { limitless: creds },
      });
      await accounts.limitless.createOrder(makeOrderParams()).then(
        () => {
          throw new Error('expected malformed createOrder credentials to fail closed');
        },
        (err: unknown) => assertNoLeakAndCode(err, ValidationError, 'BAD_REQUEST'),
      );
      await accounts.limitless.cancelOrder(ORDER_ID).then(
        () => {
          throw new Error('expected malformed cancelOrder credentials to fail closed');
        },
        (err: unknown) => assertNoLeakAndCode(err, ValidationError, 'BAD_REQUEST'),
      );
    }

    // Path-traversal and blank order ids fail closed on cancelOrder().
    const validAccounts = createVenueAccountsClient({
      fetchImpl,
      limitlessBaseUrl: API,
      venueCredentials: {
        limitless: { scopedApiKey: SCOPED_KEY, scopedApiSecret: SCOPED_SECRET },
      },
    });
    for (const badId of ['', '   ', '.', '..']) {
      await expect(validAccounts.limitless.cancelOrder(badId)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }

    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
