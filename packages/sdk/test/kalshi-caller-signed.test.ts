// kalshi-caller-signed.test.ts: the browser-safe signer, its SDK routes, and a direct write.
// The browser-safe routes use NON-EXTRACTABLE WebCrypto private keys, as the Terminal does.
// The SDK can sign but can never export those keys, and Core never receives them.
import {
  constants,
  createPublicKey,
  generateKeyPairSync,
  verify,
  type KeyObject,
} from 'node:crypto';
import { webcrypto } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { createVenueAccountsClient, Predictefy, signKalshiCallerRequest } from '../src/index.js';
import { jsonResponse, ok, parseUrl } from './helpers.js';

const CREATE_PATH = '/trade-api/v2/portfolio/events/orders';
const STATUS_PATH = '/trade-api/v2/portfolio/orders';
const ORDER_ID = 'order-123';
const EXECUTION_ID = '44444444-4444-4444-4444-444444444444';

async function rsaPssPair(): Promise<webcrypto.CryptoKeyPair> {
  return (await webcrypto.subtle.generateKey(
    {
      name: 'RSA-PSS',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    // The PRIVATE key is non-extractable, exactly like the Terminal's browser-held key.
    false,
    ['sign', 'verify'],
  )) as webcrypto.CryptoKeyPair;
}

async function spkiPublicKey(key: webcrypto.CryptoKey): Promise<KeyObject> {
  const spki = await webcrypto.subtle.exportKey('spki', key);
  return createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
}

function headersRecord(headers: NonNullable<RequestInit>['headers']): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    return Object.fromEntries(Array.from(headers.entries()));
  }
  if (Array.isArray(headers)) {
    const pairs = headers as Array<[string, string]>;
    return Object.fromEntries(pairs.map(([key, value]) => [key.toLowerCase(), String(value)]));
  }
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
}

describe('Kalshi caller-signed signer', () => {
  it('signs timestamp + METHOD + path with a non-extractable RSA-PSS key', async () => {
    const pair = await rsaPssPair();
    expect(pair.privateKey.extractable).toBe(false);

    const headers = await signKalshiCallerRequest({
      apiKeyId: 'kalshi-key-id',
      privateKey: pair.privateKey,
      method: 'post',
      // The query string is excluded from Kalshi's signed message.
      path: `${CREATE_PATH}?subaccount=0`,
      timestamp: 1_700_000_000_000,
    });
    expect(headers['KALSHI-ACCESS-KEY']).toBe('kalshi-key-id');
    expect(headers['KALSHI-ACCESS-TIMESTAMP']).toBe('1700000000000');
    const message = Buffer.from(`1700000000000POST${CREATE_PATH}`);
    expect(
      verify(
        'sha256',
        message,
        {
          key: await spkiPublicKey(pair.publicKey),
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(headers['KALSHI-ACCESS-SIGNATURE'], 'base64'),
      ),
    ).toBe(true);
  });

  it('uses strictly increasing default timestamps so Ed25519 signatures cannot collide', async () => {
    // Ed25519 is deterministic. Two orders signed in the same millisecond for the same method and
    // path would produce identical signature bytes, which Core's durable one-use record refuses.
    const pair = (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, false, [
      'sign',
      'verify',
    ])) as webcrypto.CryptoKeyPair;
    const originalNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const first = await signKalshiCallerRequest({
        apiKeyId: 'kalshi-key-id',
        privateKey: pair.privateKey,
        method: 'POST',
        path: CREATE_PATH,
      });
      const second = await signKalshiCallerRequest({
        apiKeyId: 'kalshi-key-id',
        privateKey: pair.privateKey,
        method: 'POST',
        path: CREATE_PATH,
      });
      expect(Number(second['KALSHI-ACCESS-TIMESTAMP'])).toBe(
        Number(first['KALSHI-ACCESS-TIMESTAMP']) + 1,
      );
      expect(second['KALSHI-ACCESS-SIGNATURE']).not.toBe(first['KALSHI-ACCESS-SIGNATURE']);
    } finally {
      Date.now = originalNow;
    }
  });

  it('signs with a non-extractable Ed25519 key', async () => {
    const pair = (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, false, [
      'sign',
      'verify',
    ])) as webcrypto.CryptoKeyPair;
    expect(pair.privateKey.extractable).toBe(false);
    const headers = await signKalshiCallerRequest({
      apiKeyId: 'kalshi-key-id',
      privateKey: pair.privateKey,
      method: 'GET',
      path: `${STATUS_PATH}/${ORDER_ID}`,
      timestamp: 1_700_000_000_001,
    });
    expect(
      verify(
        null,
        Buffer.from(`1700000000001GET${STATUS_PATH}/${ORDER_ID}`),
        await spkiPublicKey(pair.publicKey),
        Buffer.from(headers['KALSHI-ACCESS-SIGNATURE'], 'base64'),
      ),
    ).toBe(true);
  });

  it('refuses a key type Kalshi does not accept, and a non-absolute path', async () => {
    const ecdsa = (await webcrypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify'],
    )) as webcrypto.CryptoKeyPair;
    await expect(
      signKalshiCallerRequest({
        apiKeyId: 'kalshi-key-id',
        privateKey: ecdsa.privateKey,
        method: 'POST',
        path: CREATE_PATH,
      }),
    ).rejects.toThrow('RSA-PSS');
    const pair = await rsaPssPair();
    await expect(
      signKalshiCallerRequest({
        apiKeyId: 'kalshi-key-id',
        privateKey: pair.privateKey,
        method: 'POST',
        path: 'portfolio/orders',
      }),
    ).rejects.toThrow('start with "/"');
  });
});

describe('Kalshi direct account writes', () => {
  it('rejects redirects when sending a signed order directly to Kalshi', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const fetchImpl = jest
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ order_id: ORDER_ID, ts_ms: 1_700_000_000_000 }));
    const accounts = createVenueAccountsClient({
      fetchImpl,
      venueCredentials: { kalshi: { apiKeyId: 'kalshi-key-id', privateKeyPem } },
    });

    await accounts.kalshi.createOrder({
      marketId: 'KALSHI-TEST',
      outcomeId: 'yes',
      side: 'buy',
      type: 'limit',
      amount: 1,
      price: 0.42,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://external-api.kalshi.com${CREATE_PATH}`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          'KALSHI-ACCESS-KEY': 'kalshi-key-id',
          'KALSHI-ACCESS-SIGNATURE': expect.any(String),
        }),
      }),
    );
  });
});

describe('ExecClient caller-signed Kalshi routes', () => {
  it('submits a built order with the caller headers and no key in the body', async () => {
    const pair = await rsaPssPair();
    const calls: Array<{
      method: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    const fetchMock = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      calls.push({
        method: init?.method ?? 'GET',
        url,
        headers: headersRecord(init?.headers),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (url.includes('/caller-auth-request')) {
        return ok({
          venue: 'kalshi',
          purpose: 'submit',
          intent: 'order',
          method: 'POST',
          path: CREATE_PATH,
          headers: ['KALSHI-ACCESS-KEY', 'KALSHI-ACCESS-TIMESTAMP', 'KALSHI-ACCESS-SIGNATURE'],
          timestampUnit: 'milliseconds',
          timestampWindowMs: 300_000,
          messageFormat: 'timestamp + METHOD + path',
          signatureAlgorithms: ['RSA-PSS-SHA256', 'Ed25519'],
          body: { ticker: 'KX-TEST' },
        });
      }
      if (url.endsWith('/orders/submit')) {
        return ok({
          executionId: EXECUTION_ID,
          venue: 'kalshi',
          intent: 'order',
          status: 'acked',
          unsigned: { ticker: 'KX-TEST' },
          submittedArtifact: { ticker: 'KX-TEST' },
          venueRef: ORDER_ID,
          notionalUsd: 1,
          feeEstimate: null,
          error: null,
        });
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;

    const sdk = new Predictefy({
      apiKey: 'pk_test',
      baseUrl: 'https://reads.example.test',
      execBaseUrl: 'https://exec.example.test',
      fetch: fetchMock,
    });
    const result = await sdk.exec.submitKalshiCallerSigned({
      venue: 'kalshi',
      executionId: EXECUTION_ID,
      apiKeyId: 'kalshi-key-id',
      privateKey: pair.privateKey,
      subaccount: 2,
    });
    expect(result.status).toBe('acked');
    expect(calls).toHaveLength(2);
    const described = parseUrl(calls[0]!.url);
    expect(described.path).toBe(`/v1/exec/kalshi/orders/${EXECUTION_ID}/caller-auth-request`);
    // The submit-only subaccount must be in the described body, so the caller signs the exact
    // request Core will relay.
    expect(described.params.get('purpose')).toBe('submit');
    expect(described.params.get('subaccount')).toBe('2');
    expect(calls[0]!.method).toBe('GET');

    const submit = calls[1]!;
    expect(submit.url).toBe('https://exec.example.test/v1/exec/kalshi/orders/submit');
    expect(submit.method).toBe('POST');
    expect(submit.headers['kalshi-access-key']).toBe('kalshi-key-id');
    expect(submit.headers['idempotency-key']).toBeTruthy();
    const body = JSON.parse(submit.body) as Record<string, unknown>;
    expect(body).toEqual({ executionId: EXECUTION_ID, subaccount: 2 });
    // The private key never enters the request: the body is exactly the two route fields.
    expect(Object.keys(body).sort()).toEqual(['executionId', 'subaccount']);

    const timestamp = submit.headers['kalshi-access-timestamp'];
    expect(timestamp).toMatch(/^\d{13}$/);
    expect(
      verify(
        'sha256',
        Buffer.from(`${timestamp}POST${CREATE_PATH}`),
        {
          key: await spkiPublicKey(pair.publicKey),
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(submit.headers['kalshi-access-signature']!, 'base64'),
      ),
    ).toBe(true);
  });

  it('refreshes with a caller-signed GET and the exact status path', async () => {
    const pair = await rsaPssPair();
    const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const fetchMock = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      calls.push({
        method: init?.method ?? 'GET',
        url,
        headers: headersRecord(init?.headers),
      });
      if (url.includes('/caller-auth-request')) {
        return ok({
          venue: 'kalshi',
          purpose: 'refresh',
          intent: 'order',
          method: 'GET',
          path: `${STATUS_PATH}/${ORDER_ID}`,
          headers: [],
          timestampUnit: 'milliseconds',
          timestampWindowMs: 300_000,
          messageFormat: 'timestamp + METHOD + path',
          signatureAlgorithms: ['RSA-PSS-SHA256'],
        });
      }
      if (url.endsWith('/refresh')) {
        return ok({
          executionId: EXECUTION_ID,
          venue: 'kalshi',
          intent: 'order',
          status: 'filled',
          unsigned: { ticker: 'KX-TEST' },
          submittedArtifact: { ticker: 'KX-TEST' },
          venueRef: ORDER_ID,
          notionalUsd: 1,
          feeEstimate: null,
          error: null,
          fills: [],
        });
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;

    const sdk = new Predictefy({
      apiKey: 'pk_test',
      baseUrl: 'https://reads.example.test',
      execBaseUrl: 'https://exec.example.test',
      fetch: fetchMock,
    });
    const result = await sdk.exec.refreshKalshiCallerSigned({
      venue: 'kalshi',
      executionId: EXECUTION_ID,
      apiKeyId: 'kalshi-key-id',
      privateKey: pair.privateKey,
    });
    expect(result.status).toBe('filled');
    expect(calls[0]!.url).toContain('purpose=refresh');
    const refresh = calls[1]!;
    expect(refresh.method).toBe('POST');
    expect(refresh.url).toBe(
      `https://exec.example.test/v1/exec/kalshi/orders/${EXECUTION_ID}/refresh`,
    );
    const timestamp = refresh.headers['kalshi-access-timestamp']!;
    expect(
      verify(
        'sha256',
        Buffer.from(`${timestamp}GET${STATUS_PATH}/${ORDER_ID}`),
        {
          key: await spkiPublicKey(pair.publicKey),
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(refresh.headers['kalshi-access-signature']!, 'base64'),
      ),
    ).toBe(true);
  });

  // 2026-11-10 (review high 3): the cancel verb had no SDK test at all. It builds the bounded
  // cancel intent, signs the exact DELETE path, and submits with the caller headers.
  it('cancels through the caller-signed DELETE path', async () => {
    const pair = await rsaPssPair();
    const cancelId = '55555555-5555-4555-8555-555555555555';
    const calls: Array<{
      method: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    const fetchMock = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      calls.push({
        method: init?.method ?? 'GET',
        url,
        headers: headersRecord(init?.headers),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (url.endsWith(`/orders/${EXECUTION_ID}/cancel`)) {
        return ok({ executionId: cancelId, venue: 'kalshi', intent: 'cancel', status: 'built' });
      }
      if (url.includes('/caller-auth-request')) {
        expect(url).toContain(`/orders/${cancelId}/caller-auth-request`);
        return ok({
          venue: 'kalshi',
          purpose: 'submit',
          intent: 'cancel',
          method: 'DELETE',
          path: `${CREATE_PATH}/${ORDER_ID}`,
          headers: ['KALSHI-ACCESS-KEY', 'KALSHI-ACCESS-TIMESTAMP', 'KALSHI-ACCESS-SIGNATURE'],
          timestampUnit: 'milliseconds',
          timestampWindowMs: 300_000,
          messageFormat: 'timestamp + METHOD + path',
          signatureAlgorithms: ['RSA-PSS-SHA256'],
        });
      }
      if (url.endsWith('/orders/submit')) {
        return ok({ executionId: cancelId, venue: 'kalshi', intent: 'cancel', status: 'canceled' });
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;

    const sdk = new Predictefy({
      apiKey: 'pk_test',
      baseUrl: 'https://reads.example.test',
      execBaseUrl: 'https://exec.example.test',
      fetch: fetchMock,
    });
    const result = await sdk.exec.cancelKalshiCallerSigned({
      venue: 'kalshi',
      executionId: EXECUTION_ID,
      apiKeyId: 'kalshi-key-id',
      privateKey: pair.privateKey,
    });
    expect(result.status).toBe('canceled');
    expect(calls).toHaveLength(3);
    expect(calls[0]!.method).toBe('POST');
    expect(parseUrl(calls[0]!.url).path).toBe(`/v1/exec/kalshi/orders/${EXECUTION_ID}/cancel`);
    const submit = calls[2]!;
    expect(submit.url).toBe('https://exec.example.test/v1/exec/kalshi/orders/submit');
    expect(JSON.parse(submit.body)).toEqual({ executionId: cancelId });
    const timestamp = submit.headers['kalshi-access-timestamp']!;
    expect(
      verify(
        'sha256',
        Buffer.from(`${timestamp}DELETE${CREATE_PATH}/${ORDER_ID}`),
        {
          key: await spkiPublicKey(pair.publicKey),
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(submit.headers['kalshi-access-signature']!, 'base64'),
      ),
    ).toBe(true);
  });
});
