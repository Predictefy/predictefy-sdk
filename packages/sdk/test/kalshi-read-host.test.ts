// kalshi-read-host.test.ts: Kalshi GETs use the dedicated read hosts, writes stay on trading hosts.
import { constants, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import { KalshiAccountClient } from '../src/index.js';
import { resolveKalshiHosts } from '../src/venue-accounts/kalshi.js';
import { fakeFetch, jsonResponse } from './helpers.js';

const PROD = 'https://external-api.kalshi.com';
const PROD_READ = 'https://external-api-read.kalshi.com';
const DEMO = 'https://external-api.demo.kalshi.co';
const DEMO_READ = 'https://external-api-read.demo.kalshi.co';
const LOCAL = 'http://127.0.0.1:9999';
const NOW = 1_700_000_000_000;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const credentials = {
  apiKeyId: 'kalshi-key-id',
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const order = {
  marketId: 'KXTEST',
  outcomeId: 'yes',
  side: 'buy',
  type: 'limit',
  amount: 1,
  price: 0.5,
} as const;

/** Run every read, then one create and one cancel, and return the venue calls in that order. */
async function runClient(hosts: { baseUrl?: string; readBaseUrl?: string }) {
  const { fn, calls } = fakeFetch(
    jsonResponse({ balance: 1 }),
    jsonResponse({ orders: [] }),
    jsonResponse({ fills: [] }),
    jsonResponse({ market_positions: [] }),
    jsonResponse({ order_id: 'o-1', fill_count: '0.00', remaining_count: '1.00', ts_ms: NOW }),
    jsonResponse({ order_id: 'o-1', reduced_by: '1.00', ts_ms: NOW }),
  );
  const client = new KalshiAccountClient({
    ...hosts,
    credentials,
    fetchImpl: fn,
    clock: () => NOW,
  });
  await client.fetchBalance();
  await client.fetchOpenOrders();
  await client.fetchFills();
  await client.fetchPositions();
  await client.createOrder(order);
  await client.cancelOrder('o-1');
  return calls;
}

describe('KalshiAccountClient read host routing', () => {
  it.each([
    ['prod default', {}, PROD_READ, PROD],
    ['demo', { baseUrl: DEMO }, DEMO_READ, DEMO],
    ['custom base for both', { baseUrl: LOCAL }, LOCAL, LOCAL],
    [
      'explicit read base',
      { baseUrl: LOCAL, readBaseUrl: 'http://127.0.0.1:8888/' },
      'http://127.0.0.1:8888',
      LOCAL,
    ],
    ['explicit read base only', { readBaseUrl: LOCAL }, LOCAL, PROD],
    ['read host given as base', { baseUrl: PROD_READ }, PROD_READ, PROD],
  ])('%s: GET and writes use their own host', async (_name, hosts, read, trading) => {
    const calls = await runClient(hosts);
    expect(calls.map((call) => [call.method, new URL(call.url).origin])).toEqual([
      ...Array.from({ length: 4 }, () => ['GET', read]),
      ['POST', trading],
      ['DELETE', trading],
    ]);
  });

  it('keeps timestamp + METHOD + path signatures valid on both hosts', async () => {
    const calls = await runClient({});
    expect(calls).toHaveLength(6);
    for (const { method, url, headers } of calls) {
      expect(
        verify(
          'sha256',
          // The query string is never signed.
          Buffer.from(`${NOW}${method}${new URL(url).pathname}`),
          {
            key: publicKey,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
          },
          Buffer.from(headers['KALSHI-ACCESS-SIGNATURE']!, 'base64'),
        ),
      ).toBe(true);
    }
  });
});

describe('resolveKalshiHosts', () => {
  it.each([
    ['https://api.elections.kalshi.com', 'https://api.elections.kalshi.com', PROD_READ],
    ['https://demo-api.kalshi.co', 'https://demo-api.kalshi.co', DEMO_READ],
    [`${PROD}//`, PROD, PROD_READ],
    ['HTTPS://External-API.Kalshi.com', 'HTTPS://External-API.Kalshi.com', PROD_READ],
    [`${DEMO_READ}/`, DEMO, DEMO_READ],
    ['https://external-api-read.kalshi.com.', PROD, 'https://external-api-read.kalshi.com.'],
    // Lookalike and unparseable values are custom values, so they stay unchanged.
    [
      'https://external-api.kalshi.com.evil.test',
      'https://external-api.kalshi.com.evil.test',
      'https://external-api.kalshi.com.evil.test',
    ],
    ['http://127.0.0.1:8080/proxy', 'http://127.0.0.1:8080/proxy', 'http://127.0.0.1:8080/proxy'],
    ['not a url', 'not a url', 'not a url'],
    ['', '', ''],
  ])('maps %j', (input, baseUrl, readBaseUrl) => {
    expect(resolveKalshiHosts(input)).toEqual({ baseUrl, readBaseUrl });
  });
});

describe('KalshiAccountClient write error details', () => {
  const failWithError = (error: Record<string, unknown>) => {
    const { fn } = fakeFetch(jsonResponse({ error }, { status: 400 }));
    return new KalshiAccountClient({ credentials, fetchImpl: fn }).createOrder(order);
  };
  const failWith = (details: unknown) =>
    failWithError({ code: 'invalid_order', message: 'invalid order', details });

  it('keeps the venue detail text and redacts credentials in it', async () => {
    await expect(failWith('post only cross')).rejects.toMatchObject({
      code: 'invalid_order',
      message: 'invalid order: post only cross',
    });
    await expect(failWith(`key ${credentials.apiKeyId}`)).rejects.toMatchObject({
      message: 'invalid order: key [redacted]',
    });
  });

  it.each([null, '', 7, { reason: 'x' }])('ignores unusable details %j', async (details) => {
    await expect(failWith(details)).rejects.toMatchObject({ message: 'invalid order' });
  });

  it.each([undefined, null, '', '  ', 7])(
    'keeps and redacts details when message is %j',
    async (message) => {
      await expect(
        failWithError({ code: 'invalid_order', message, details: 'post only cross' }),
      ).rejects.toMatchObject({ code: 'invalid_order', message: 'post only cross' });
      await expect(
        failWithError({
          code: 'invalid_order',
          message,
          details: `key ${credentials.apiKeyId} pem ${credentials.privateKeyPem}`,
        }),
      ).rejects.toMatchObject({ message: 'key [redacted] pem [redacted]' });
    },
  );

  it('does not repeat details that equal the message', async () => {
    await expect(failWith('invalid order')).rejects.toMatchObject({ message: 'invalid order' });
  });

  it.each([undefined, null, '', '  ', 7, {}])(
    'uses the HTTP status when message is missing and details is %j',
    async (details) => {
      await expect(failWithError({ code: 'invalid_order', details })).rejects.toMatchObject({
        message: 'Kalshi venue request failed with HTTP 400',
      });
    },
  );

  it('redacts the live request signature and auth header values echoed in error details or message', async () => {
    let seenSignature = '';
    const echoFetch =
      (bodyOf: (signature: string) => Record<string, unknown>): typeof fetch =>
      async (_input, init) => {
        const headers = new Headers(init?.headers);
        seenSignature = headers.get('KALSHI-ACCESS-SIGNATURE') ?? '';
        expect(seenSignature).toBeTruthy();
        return jsonResponse({ error: bodyOf(seenSignature) }, { status: 400 });
      };

    const runErrorMessage = async (
      bodyOf: (signature: string) => Record<string, unknown>,
    ): Promise<string> => {
      try {
        await new KalshiAccountClient({
          credentials,
          fetchImpl: echoFetch(bodyOf),
          clock: () => NOW,
        }).createOrder(order);
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        return (err as Error).message;
      }
      throw new Error('expected createOrder to reject');
    };

    const detailsMsg = await runErrorMessage((sig) => ({
      code: 'invalid_order',
      message: 'invalid order',
      details: `rejected KALSHI-ACCESS-SIGNATURE: ${sig} (raw ${sig})`,
    }));
    expect(detailsMsg).not.toContain(seenSignature);
    expect(detailsMsg).toBe(
      'invalid order: rejected KALSHI-ACCESS-SIGNATURE: [redacted] (raw [redacted])',
    );

    const messageMsg = await runErrorMessage((sig) => ({
      code: 'invalid_order',
      message: `bad signature ${sig}`,
      details: 'KALSHI-ACCESS-SIGNATURE: another-leaked-signature',
    }));
    expect(messageMsg).not.toContain(seenSignature);
    expect(messageMsg).not.toContain('another-leaked-signature');
    expect(messageMsg).toBe('bad signature [redacted]: KALSHI-ACCESS-SIGNATURE: [redacted]');

    const detailsOnlyMsg = await runErrorMessage((sig) => ({
      code: 'invalid_order',
      details: `sig=${sig}`,
    }));
    expect(detailsOnlyMsg).not.toContain(seenSignature);
    expect(detailsOnlyMsg).toBe('sig=[redacted]');
  });

  it('redacts the live request signature echoed in batch item error details', async () => {
    let seenSignature = '';
    const fetchImpl: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenSignature = headers.get('KALSHI-ACCESS-SIGNATURE') ?? '';
      expect(seenSignature).toBeTruthy();
      return jsonResponse(
        {
          orders: [
            {
              client_order_id: 'c-1',
              error: {
                code: 'invalid_order',
                message: 'rejected',
                details: `echo ${seenSignature} KALSHI-ACCESS-SIGNATURE: other-sig`,
              },
            },
          ],
        },
        { status: 201 },
      );
    };

    const client = new KalshiAccountClient({
      credentials,
      fetchImpl,
      clock: () => NOW,
    });
    const res = await client.batchCreateOrders([{ ...order, clientOrderId: 'c-1' }]);
    expect(res.results[0]?.error?.details).not.toContain(seenSignature);
    expect(res.results[0]?.error?.details).not.toContain('other-sig');
    expect(res.results[0]?.error?.details).toBe(
      'echo [redacted] KALSHI-ACCESS-SIGNATURE: [redacted]',
    );
  });
});
