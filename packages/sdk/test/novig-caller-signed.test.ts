// novig-caller-signed.test.ts: the browser-safe Novig V3 signer and the SDK routes that use it.
// Every signature is made with a NON-EXTRACTABLE WebCrypto private key, the custody the Terminal
// uses: the SDK can sign but can never export the key, and Core never receives it.
//
// Canonical string (https://docs.novig.com/api/signing.md):
//   NOVIG-V3
//   {unix_millis}
//   {METHOD}
//   {path}
//   {canonical_query}
//   {lowercase_hex(sha256(raw_body))}
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { webcrypto } from 'node:crypto';
import { describe, expect, it } from '@jest/globals';
import { Predictefy, signNovigCallerRequest } from '../src/index.js';
import { ok, parseUrl } from './helpers.js';

const ORDERS_PATH = '/v3/orders';
const ORDER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const EXECUTION_ID = '44444444-4444-4444-4444-444444444444';
const CANCEL_ID = '55555555-5555-4555-8555-555555555555';
const KEY_ID = '8f14e45f-ceea-467a-9b1c-3f2a51c8d7e0';
const OUTCOME_ID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const TIMESTAMP = 1_755_000_000_000;
const BODY = {
  outcomeId: OUTCOME_ID,
  price: '0.665',
  qty: 110,
  tif: 'GTC',
};
const BODY_STRING = JSON.stringify(BODY);
const BODY_SHA256 = createHash('sha256').update(BODY_STRING).digest('hex');
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

async function ed25519Pair(): Promise<webcrypto.CryptoKeyPair> {
  return (await webcrypto.subtle.generateKey({ name: 'Ed25519' }, false, [
    'sign',
    'verify',
  ])) as webcrypto.CryptoKeyPair;
}

async function p256Pair(): Promise<webcrypto.CryptoKeyPair> {
  return (await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])) as webcrypto.CryptoKeyPair;
}

async function spkiPublicKey(key: webcrypto.CryptoKey): Promise<KeyObject> {
  const spki = await webcrypto.subtle.exportKey('spki', key);
  return createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
}

function expectP256DerSignature(signature: Buffer): void {
  expect(signature.length).toBeLessThanOrEqual(72);
  expect(signature[0]).toBe(0x30);
  expect(signature[1]).toBe(signature.length - 2);

  let offset = 2;
  for (let component = 0; component < 2; component += 1) {
    expect(signature[offset]).toBe(0x02);
    const length = signature.readUInt8(offset + 1);
    expect(length).toBeGreaterThan(0);
    expect(length).toBeLessThanOrEqual(33);

    const start = offset + 2;
    offset = start + length;
    expect(offset).toBeLessThanOrEqual(signature.length);

    // DER adds a zero byte only when the high bit would otherwise mark a negative integer.
    const firstByte = signature.readUInt8(start);
    expect(firstByte).toBeLessThan(0x80);
    if (length === 33) expect(firstByte).toBe(0);
    if (firstByte === 0) {
      expect(length).toBeGreaterThan(1);
      expect(signature[start + 1]).toBeGreaterThanOrEqual(0x80);
    }
  }
  expect(offset).toBe(signature.length);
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

function canonical(input: {
  timestamp: string;
  method: string;
  path: string;
  canonicalQuery: string;
  bodyString?: string;
}): string {
  const hash =
    input.bodyString === undefined
      ? EMPTY_SHA256
      : createHash('sha256').update(input.bodyString).digest('hex');
  return [
    'NOVIG-V3',
    input.timestamp,
    input.method.toUpperCase(),
    input.path,
    input.canonicalQuery,
    hash,
  ].join('\n');
}

describe('Novig V3 caller-signed signer', () => {
  it('signs the six-line NOVIG-V3 string with a non-extractable Ed25519 key', async () => {
    const pair = await ed25519Pair();
    expect(pair.privateKey.extractable).toBe(false);

    const headers = await signNovigCallerRequest({
      keyId: KEY_ID,
      privateKey: pair.privateKey,
      method: 'post',
      path: ORDERS_PATH,
      canonicalQuery: '',
      bodyString: BODY_STRING,
      timestamp: TIMESTAMP,
    });

    expect(headers['Novig-Key-Id']).toBe(KEY_ID);
    expect(headers['Novig-Timestamp']).toBe(String(TIMESTAMP));
    const message = canonical({
      timestamp: String(TIMESTAMP),
      method: 'POST',
      path: ORDERS_PATH,
      canonicalQuery: '',
      bodyString: BODY_STRING,
    });
    expect(
      verify(
        null,
        Buffer.from(message),
        await spkiPublicKey(pair.publicKey),
        Buffer.from(headers['Novig-Signature'], 'base64'),
      ),
    ).toBe(true);
  });

  it('signs a P-256 ECDSA/SHA-256 string and emits the DER signature Novig requires', async () => {
    const pair = await p256Pair();
    expect(pair.privateKey.extractable).toBe(false);
    const headers = await signNovigCallerRequest({
      keyId: KEY_ID,
      privateKey: pair.privateKey,
      method: 'DELETE',
      path: `${ORDERS_PATH}/${ORDER_ID}`,
      timestamp: TIMESTAMP,
    });
    const signature = Buffer.from(headers['Novig-Signature'], 'base64');
    expectP256DerSignature(signature);
    expect(
      verify(
        'sha256',
        Buffer.from(
          canonical({
            timestamp: String(TIMESTAMP),
            method: 'DELETE',
            path: `${ORDERS_PATH}/${ORDER_ID}`,
            canonicalQuery: '',
          }),
        ),
        await spkiPublicKey(pair.publicKey),
        signature,
      ),
    ).toBe(true);
  });

  it.each([
    [64, 29, 29],
    [68, 31, 31],
    [69, 31, 32],
    [70, 32, 32],
    [71, 32, 33],
    [72, 33, 33],
  ])('accepts a %i-byte P-256 DER signature shape', (totalLength, rLength, sLength) => {
    const integers = [rLength, sLength].map((length) => {
      const bytes = Buffer.alloc(length, 0x01);
      if (length === 33) {
        bytes[0] = 0;
        bytes[1] = 0x80;
      }
      return Buffer.concat([Buffer.from([0x02, length]), bytes]);
    });
    const signature = Buffer.concat([Buffer.from([0x30, totalLength - 2]), ...integers]);
    expect(signature).toHaveLength(totalLength);
    expectP256DerSignature(signature);
  });

  it('rejects a raw 64-byte IEEE P1363 signature shape', () => {
    const rawSignature = Buffer.alloc(64, 0x01);
    expect(() => expectP256DerSignature(rawSignature)).toThrow();
  });

  it('hashes the exact body bytes and uses the empty-body hash when there is no body', async () => {
    const pair = await ed25519Pair();
    const bodyHeaders = await signNovigCallerRequest({
      keyId: KEY_ID,
      privateKey: pair.privateKey,
      method: 'POST',
      path: ORDERS_PATH,
      bodyString: BODY_STRING,
      bodySha256: BODY_SHA256,
      timestamp: TIMESTAMP,
    });
    expect(
      verify(
        null,
        Buffer.from(
          ['NOVIG-V3', String(TIMESTAMP), 'POST', ORDERS_PATH, '', BODY_SHA256].join('\n'),
        ),
        await spkiPublicKey(pair.publicKey),
        Buffer.from(bodyHeaders['Novig-Signature'], 'base64'),
      ),
    ).toBe(true);

    const bodylessHeaders = await signNovigCallerRequest({
      keyId: KEY_ID,
      privateKey: pair.privateKey,
      method: 'GET',
      path: `${ORDERS_PATH}/${ORDER_ID}`,
      timestamp: TIMESTAMP,
    });
    expect(
      verify(
        null,
        Buffer.from(
          [
            'NOVIG-V3',
            String(TIMESTAMP),
            'GET',
            `${ORDERS_PATH}/${ORDER_ID}`,
            '',
            EMPTY_SHA256,
          ].join('\n'),
        ),
        await spkiPublicKey(pair.publicKey),
        Buffer.from(bodylessHeaders['Novig-Signature'], 'base64'),
      ),
    ).toBe(true);

    await expect(
      signNovigCallerRequest({
        keyId: KEY_ID,
        privateKey: pair.privateKey,
        method: 'POST',
        path: ORDERS_PATH,
        bodyString: BODY_STRING,
        bodySha256: '0'.repeat(64),
        timestamp: TIMESTAMP,
      }),
    ).rejects.toThrow('bodySha256');
  });

  it('uses strictly increasing default timestamps so Ed25519 signatures cannot collide', async () => {
    const pair = await ed25519Pair();
    const originalNow = Date.now;
    Date.now = () => TIMESTAMP;
    try {
      const first = await signNovigCallerRequest({
        keyId: KEY_ID,
        privateKey: pair.privateKey,
        method: 'POST',
        path: ORDERS_PATH,
        bodyString: BODY_STRING,
      });
      const second = await signNovigCallerRequest({
        keyId: KEY_ID,
        privateKey: pair.privateKey,
        method: 'POST',
        path: ORDERS_PATH,
        bodyString: BODY_STRING,
      });
      expect(Number(second['Novig-Timestamp'])).toBe(Number(first['Novig-Timestamp']) + 1);
      expect(second['Novig-Signature']).not.toBe(first['Novig-Signature']);
    } finally {
      Date.now = originalNow;
    }
  });

  it('refuses an unsupported key, a non-absolute path, and a canonical-string injection', async () => {
    const rsa = await webcrypto.subtle.generateKey(
      {
        name: 'RSA-PSS',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      false,
      ['sign', 'verify'],
    );
    await expect(
      signNovigCallerRequest({
        keyId: KEY_ID,
        privateKey: rsa.privateKey,
        method: 'POST',
        path: ORDERS_PATH,
      }),
    ).rejects.toThrow('Ed25519');

    const pair = await ed25519Pair();
    await expect(
      signNovigCallerRequest({
        keyId: KEY_ID,
        privateKey: pair.privateKey,
        method: 'POST',
        path: 'v3/orders',
      }),
    ).rejects.toThrow('start with "/"');
    await expect(
      signNovigCallerRequest({
        keyId: KEY_ID,
        privateKey: pair.privateKey,
        method: 'POST',
        path: `${ORDERS_PATH}\nGET /v3/keys`,
      }),
    ).rejects.toThrow('newline');
    await expect(
      signNovigCallerRequest({
        keyId: 'not-a-uuid',
        privateKey: pair.privateKey,
        method: 'POST',
        path: ORDERS_PATH,
      }),
    ).rejects.toThrow('UUID');
  });
});

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

function recordingFetch(handler: (call: RecordedCall) => Response): {
  fn: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input);
    const call: RecordedCall = {
      method: init?.method ?? 'GET',
      url,
      headers: headersRecord(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fn, calls };
}

function sdkWith(fetchMock: typeof fetch) {
  return new Predictefy({
    apiKey: 'pk_test',
    baseUrl: 'https://reads.example.test',
    execBaseUrl: 'https://exec.example.test',
    fetch: fetchMock,
  });
}

describe('ExecClient caller-signed Novig V3 routes', () => {
  it('submits a body-bearing order with the exact bodyString Core returned', async () => {
    const pair = await ed25519Pair();
    const fetch = recordingFetch((call) => {
      if (call.url.includes('/caller-auth-request')) {
        return ok({
          venue: 'novig',
          purpose: 'submit',
          intent: 'order',
          method: 'POST',
          path: ORDERS_PATH,
          canonicalQuery: '',
          headers: ['Novig-Key-Id', 'Novig-Timestamp', 'Novig-Signature'],
          timestampUnit: 'milliseconds',
          timestampWindowMs: 30_000,
          messageFormat: 'NOVIG-V3 six lines',
          signatureAlgorithms: ['Ed25519', 'P-256'],
          body: BODY,
          bodyString: BODY_STRING,
          bodySha256: BODY_SHA256,
        });
      }
      if (call.url.endsWith('/orders/submit')) {
        return ok({
          executionId: EXECUTION_ID,
          venue: 'novig',
          intent: 'order',
          status: 'acked',
          venueRef: ORDER_ID,
        });
      }
      throw new Error(`unexpected request ${call.url}`);
    });
    const result = await sdkWith(fetch.fn).exec.submitNovigCallerSigned({
      venue: 'novig',
      executionId: EXECUTION_ID,
      keyId: KEY_ID,
      privateKey: pair.privateKey,
    });
    expect(result.status).toBe('acked');
    expect(fetch.calls).toHaveLength(2);
    const described = parseUrl(fetch.calls[0]!.url);
    expect(described.path).toBe(`/v1/exec/novig/orders/${EXECUTION_ID}/caller-auth-request`);

    const submit = fetch.calls[1]!;
    expect(submit.url).toBe('https://exec.example.test/v1/exec/novig/orders/submit');
    expect(submit.headers['idempotency-key']).toBeTruthy();
    expect(JSON.parse(submit.body)).toEqual({
      executionId: EXECUTION_ID,
      bodyString: BODY_STRING,
    });
    const timestamp = submit.headers['novig-timestamp']!;
    expect(
      verify(
        null,
        Buffer.from(
          canonical({
            timestamp,
            method: 'POST',
            path: ORDERS_PATH,
            canonicalQuery: '',
            bodyString: BODY_STRING,
          }),
        ),
        await spkiPublicKey(pair.publicKey),
        Buffer.from(submit.headers['novig-signature']!, 'base64'),
      ),
    ).toBe(true);
  });

  it('refreshes with a caller-signed GET and no body', async () => {
    const pair = await ed25519Pair();
    const fetch = recordingFetch((call) => {
      if (call.url.includes('/caller-auth-request')) {
        return ok({
          venue: 'novig',
          purpose: 'refresh',
          intent: 'order',
          method: 'GET',
          path: `${ORDERS_PATH}/${ORDER_ID}`,
          canonicalQuery: '',
          headers: ['Novig-Key-Id', 'Novig-Timestamp', 'Novig-Signature'],
          timestampUnit: 'milliseconds',
          timestampWindowMs: 30_000,
          messageFormat: 'NOVIG-V3 six lines',
          signatureAlgorithms: ['Ed25519', 'P-256'],
        });
      }
      if (call.url.endsWith('/refresh')) {
        return ok({
          executionId: EXECUTION_ID,
          venue: 'novig',
          intent: 'order',
          status: 'filled',
          venueRef: ORDER_ID,
          fills: [],
        });
      }
      throw new Error(`unexpected request ${call.url}`);
    });
    const result = await sdkWith(fetch.fn).exec.refreshNovigCallerSigned({
      venue: 'novig',
      executionId: EXECUTION_ID,
      keyId: KEY_ID,
      privateKey: pair.privateKey,
    });
    expect(result.status).toBe('filled');
    expect(fetch.calls[0]!.url).toContain('purpose=refresh');
    const refresh = fetch.calls[1]!;
    expect(refresh.method).toBe('POST');
    expect(refresh.url).toBe(
      `https://exec.example.test/v1/exec/novig/orders/${EXECUTION_ID}/refresh`,
    );
    expect(JSON.parse(refresh.body)).toEqual({});
    const timestamp = refresh.headers['novig-timestamp']!;
    expect(
      verify(
        null,
        Buffer.from(
          canonical({
            timestamp,
            method: 'GET',
            path: `${ORDERS_PATH}/${ORDER_ID}`,
            canonicalQuery: '',
          }),
        ),
        await spkiPublicKey(pair.publicKey),
        Buffer.from(refresh.headers['novig-signature']!, 'base64'),
      ),
    ).toBe(true);
  });

  it('cancels through the caller-signed DELETE path', async () => {
    const pair = await ed25519Pair();
    const fetch = recordingFetch((call) => {
      if (call.url.endsWith(`/orders/${EXECUTION_ID}/cancel`)) {
        return ok({ executionId: CANCEL_ID, venue: 'novig', intent: 'cancel', status: 'built' });
      }
      if (call.url.includes('/caller-auth-request')) {
        expect(call.url).toContain(`/orders/${CANCEL_ID}/caller-auth-request`);
        return ok({
          venue: 'novig',
          purpose: 'submit',
          intent: 'cancel',
          method: 'DELETE',
          path: `${ORDERS_PATH}/${ORDER_ID}`,
          canonicalQuery: '',
          headers: ['Novig-Key-Id', 'Novig-Timestamp', 'Novig-Signature'],
          timestampUnit: 'milliseconds',
          timestampWindowMs: 30_000,
          messageFormat: 'NOVIG-V3 six lines',
          signatureAlgorithms: ['Ed25519', 'P-256'],
        });
      }
      if (call.url.endsWith('/orders/submit')) {
        return ok({ executionId: CANCEL_ID, venue: 'novig', intent: 'cancel', status: 'canceled' });
      }
      throw new Error(`unexpected request ${call.url}`);
    });
    const result = await sdkWith(fetch.fn).exec.cancelNovigCallerSigned({
      venue: 'novig',
      executionId: EXECUTION_ID,
      keyId: KEY_ID,
      privateKey: pair.privateKey,
    });
    expect(result.status).toBe('canceled');
    expect(fetch.calls).toHaveLength(3);
    const submit = fetch.calls[2]!;
    expect(JSON.parse(submit.body)).toEqual({ executionId: CANCEL_ID });
    const timestamp = submit.headers['novig-timestamp']!;
    expect(
      verify(
        null,
        Buffer.from(
          canonical({
            timestamp,
            method: 'DELETE',
            path: `${ORDERS_PATH}/${ORDER_ID}`,
            canonicalQuery: '',
          }),
        ),
        await spkiPublicKey(pair.publicKey),
        Buffer.from(submit.headers['novig-signature']!, 'base64'),
      ),
    ).toBe(true);
  });

  it('signs a batch cancel body with the exact orderIds array', async () => {
    const pair = await ed25519Pair();
    const secondOrder = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
    const batchBodyString = JSON.stringify({ orderIds: [ORDER_ID, secondOrder] });
    const fetch = recordingFetch((call) => {
      if (call.url.endsWith('/orders/batch-cancel')) {
        return ok({ executionId: CANCEL_ID, venue: 'novig', intent: 'cancel', status: 'built' });
      }
      if (call.url.includes('/caller-auth-request')) {
        return ok({
          venue: 'novig',
          purpose: 'submit',
          intent: 'cancel',
          method: 'DELETE',
          path: `${ORDERS_PATH}/batch`,
          canonicalQuery: '',
          headers: ['Novig-Key-Id', 'Novig-Timestamp', 'Novig-Signature'],
          timestampUnit: 'milliseconds',
          timestampWindowMs: 30_000,
          messageFormat: 'NOVIG-V3 six lines',
          signatureAlgorithms: ['Ed25519', 'P-256'],
          body: { orderIds: [ORDER_ID, secondOrder] },
          bodyString: batchBodyString,
          bodySha256: createHash('sha256').update(batchBodyString).digest('hex'),
        });
      }
      if (call.url.endsWith('/orders/submit')) {
        return ok({ executionId: CANCEL_ID, venue: 'novig', intent: 'cancel', status: 'acked' });
      }
      throw new Error(`unexpected request ${call.url}`);
    });
    const result = await sdkWith(fetch.fn).exec.cancelNovigBatchCallerSigned({
      venue: 'novig',
      executionIds: [ORDER_ID, secondOrder],
      keyId: KEY_ID,
      privateKey: pair.privateKey,
    });
    expect(result.status).toBe('acked');
    expect(JSON.parse(fetch.calls[0]!.body)).toEqual({
      executionIds: [ORDER_ID, secondOrder],
    });
    const submit = fetch.calls[2]!;
    expect(JSON.parse(submit.body)).toEqual({
      executionId: CANCEL_ID,
      bodyString: batchBodyString,
    });
  });
});
