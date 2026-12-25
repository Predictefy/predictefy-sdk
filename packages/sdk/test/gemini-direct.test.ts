// gemini-direct.test.ts - Wave 3 zero-hop GeminiDirectAdapter tests (signing, nonce, cancel, WAL).
import { describe, expect, it, jest } from '@jest/globals';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import * as shared from '../src/direct-transport/adapters/shared.js';
import { DirectEngine, DirectLeaseClient } from '../src/direct/index.js';
import type {
  DirectOrder,
  MarketExecutionSpec,
  VenueDirectAdapter,
  VenueTransport,
} from '../src/direct-transport/index.js';
import type {
  GeminiDirectAdapterOptions,
  GeminiNativeSigner,
} from '../src/venue-accounts/index.js';

// Force fallback control even on hosts where @predictefy/exec-core-node is installed.
const nativeAddon = jest.fn<typeof shared.nativeAddon>();
jest.unstable_mockModule('../src/direct-transport/adapters/shared.js', () => ({
  ...shared,
  nativeAddon,
}));

const { GeminiDirectAdapter, buildGeminiRequestHeaders } =
  await import('../src/venue-accounts/index.js');
const { DirectSession, DirectWal, WarmVenuePool } =
  await import('../src/direct-transport/index.js');

const NOW = 1_700_000_000_000;
const API_KEY = 'gemini-test-key';
const API_SECRET = 'test-secret-π';
const SYMBOL = 'GEMI-BTC-2026';
const OTHER_SYMBOL = 'GEMI-ETH-2026';
const MARKET_ID = `gemi-${SYMBOL}`;
const OTHER_MARKET_ID = `gemi-${OTHER_SYMBOL}`;
const CANONICAL_OUTCOME = `GEMI:EVT-BTC:${SYMBOL}:yes`;
const LEGACY_OUTCOME = `GEMI:${SYMBOL}:yes`;
const OTHER_OUTCOME = `GEMI:EVT-ETH:${OTHER_SYMBOL}:no`;

const baseOptions: GeminiDirectAdapterOptions = {
  apiKey: API_KEY,
  apiSecret: API_SECRET,
  nowMs: () => NOW,
};

const adapterFor = (extra: Partial<GeminiDirectAdapterOptions> = {}) =>
  new GeminiDirectAdapter({ ...baseOptions, ...extra });

const baseOrder: DirectOrder = {
  id: 'client-order-1',
  marketId: MARKET_ID,
  outcomeId: CANONICAL_OUTCOME,
  side: 'buy',
  price: 0.42,
  size: 3,
};

const otherOrder: DirectOrder = {
  id: 'client-order-2',
  marketId: OTHER_MARKET_ID,
  outcomeId: OTHER_OUTCOME,
  side: 'sell',
  price: 0.55,
  size: 2,
};

const baseSpec: MarketExecutionSpec = {
  version: 1,
  venue: 'gemini',
  marketId: MARKET_ID,
  outcomeId: CANONICAL_OUTCOME,
  exchangeContract: null,
  tickSize: '0.01',
  minOrderSize: '1',
  feeRateBps: 0,
  negRisk: false,
  takerDelayMs: 0,
  issuedAtMs: NOW,
  expiresAtMs: NOW + 60_000,
  specSeq: 1,
};

const response = (value: unknown, status = 200) => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
});

const rawReceipt = (overrides: Record<string, unknown> = {}) => ({
  orderId: 4242,
  status: 'accepted',
  symbol: SYMBOL,
  side: 'buy',
  outcome: 'yes',
  orderType: 'limit',
  quantity: '3',
  filledQuantity: '0',
  remainingQuantity: '3',
  price: '0.42',
  createdAt: '2026-12-20T00:00:00.000Z',
  ...overrides,
});

function decodePayload(headers: Record<string, string>): Record<string, unknown> {
  const raw = headers['X-GEMINI-PAYLOAD'] ?? headers['x-gemini-payload'];
  return JSON.parse(Buffer.from(raw!, 'base64').toString('utf8')) as Record<string, unknown>;
}

function expectedSig(secret: string, payloadJson: string): { payload: string; signature: string } {
  const payload = Buffer.from(payloadJson, 'utf8').toString('base64');
  const signature = createHmac('sha384', secret).update(payload).digest('hex');
  return { payload, signature };
}

function verifyHeaders(
  req: { method: string; path: string; headers: Record<string, string>; body: string },
  expectedPath: string,
  secret = API_SECRET,
) {
  expect(req.method).toBe('POST');
  expect(req.path).toBe(expectedPath);
  expect(req.body).toBe('');
  // WarmVenuePool forbids Content-Length headers.
  expect(Object.keys(req.headers).map((k) => k.toLowerCase())).not.toContain('content-length');
  const rawJson = Buffer.from(req.headers['X-GEMINI-PAYLOAD']!, 'base64').toString('utf8');
  const payload = JSON.parse(rawJson) as Record<string, unknown>;
  const ref = buildGeminiRequestHeaders({
    credentials: { apiKey: API_KEY, apiSecret: secret },
    payload,
  });
  expect(req.headers['X-GEMINI-APIKEY']).toBe(API_KEY);
  expect(req.headers['X-GEMINI-PAYLOAD']).toBe(ref['X-GEMINI-PAYLOAD']);
  expect(req.headers['X-GEMINI-SIGNATURE']).toBe(ref['X-GEMINI-SIGNATURE']);
  expect(req.headers['Content-Type']).toBe('text/plain');
  expect(req.headers['Cache-Control']).toBe('no-cache');
  return payload;
}

describe('GeminiDirectAdapter signing and native parity', () => {
  it('matches the Rust exec-core HMAC-SHA384 cancel vector (pure-Node fallback)', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({
      apiKey: 'test-key',
      apiSecret: 'test-secret-π',
      account: 'café',
      nowMs: () => 1_700_000_000_123,
    });
    expect(adapter.venue).toBe('gemini');
    expect(adapter.origin).toBe('https://api.gemini.com');

    const req = adapter.signCancel('123456789');
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/v1/prediction-markets/order/cancel');
    expect(req.body).toBe('');
    expect(req.headers['X-GEMINI-APIKEY']).toBe('test-key');
    expect(req.headers['X-GEMINI-PAYLOAD']).toBe(
      'eyJyZXF1ZXN0IjoiL3YxL3ByZWRpY3Rpb24tbWFya2V0cy9vcmRlci9jYW5jZWwi' +
        'LCJub25jZSI6MTcwMDAwMDAwMDEyMywiYWNjb3VudCI6ImNhZsOpIiwib3JkZXJJ' +
        'ZCI6MTIzNDU2Nzg5fQ==',
    );
    expect(req.headers['X-GEMINI-SIGNATURE']).toBe(
      'f8d5b831bdda2559589d99234c38575b9cef387ad5bafdaf' +
        'c310cbce3e9b6cbc43562242b3c076fe1727e9285a909486',
    );
    adapter.close();
  });

  it('uses native GeminiSigner when available and closes owned signer once', () => {
    const construct = jest.fn();
    const close = jest.fn();
    const signPayloadJson = jest.fn((payloadJson: string) => ({
      apiKey: API_KEY,
      ...expectedSig(API_SECRET, payloadJson),
    }));
    nativeAddon.mockReturnValueOnce({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      GeminiSigner: class {
        constructor(key: string, secret: string) {
          construct(key, secret);
        }
        signPayloadJson = signPayloadJson;
        close = close;
      },
    } as unknown as shared.NativeAddon);

    const adapter = adapterFor({ account: 'primary' });
    const orderReq = adapter.signOrder(baseOrder, baseSpec, 1);
    const cancelReq = adapter.signCancel('4242');

    expect(construct).toHaveBeenCalledTimes(1);
    expect(construct).toHaveBeenCalledWith(API_KEY, API_SECRET);
    expect(signPayloadJson).toHaveBeenCalledTimes(2);
    expect(verifyHeaders(orderReq, '/v1/prediction-markets/order')).toEqual({
      request: '/v1/prediction-markets/order',
      nonce: NOW,
      account: 'primary',
      symbol: SYMBOL,
      orderType: 'limit',
      side: 'buy',
      quantity: '3',
      price: '0.42',
      outcome: 'yes',
      timeInForce: 'good-til-cancel',
    });
    expect(verifyHeaders(cancelReq, '/v1/prediction-markets/order/cancel')).toEqual({
      request: '/v1/prediction-markets/order/cancel',
      nonce: NOW + 1,
      account: 'primary',
      orderId: 4242,
    });

    adapter.close();
    adapter.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('falls back to native signGeminiPayload when GeminiSigner class is absent', () => {
    const signGeminiPayload = jest.fn((key: string, secret: string, payloadJson: string) => ({
      apiKey: key,
      ...expectedSig(secret, payloadJson),
    }));
    nativeAddon.mockReturnValueOnce({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      signGeminiPayload,
    } as unknown as shared.NativeAddon);

    const adapter = adapterFor();
    const req = adapter.signOrder(baseOrder, baseSpec, 0);
    expect(signGeminiPayload).toHaveBeenCalledTimes(1);
    verifyHeaders(req, '/v1/prediction-markets/order');
    adapter.close();
  });

  it('fails closed when native signer returns mismatched headers or throws', () => {
    const badSigner: GeminiNativeSigner = {
      signPayloadJson: jest
        .fn<GeminiNativeSigner['signPayloadJson']>()
        .mockReturnValueOnce({
          apiKey: 'wrong-key',
          payload: 'e30=',
          signature: 'aa'.repeat(48),
        })
        .mockReturnValueOnce({
          apiKey: API_KEY,
          payload: 'bad',
          signature: 'aa'.repeat(48),
        })
        .mockReturnValueOnce({
          apiKey: API_KEY,
          payload: expectedSig(
            API_SECRET,
            JSON.stringify({
              request: '/v1/prediction-markets/order/cancel',
              nonce: NOW + 2,
              orderId: 100,
            }),
          ).payload,
          signature: 'not-hex',
        })
        .mockImplementationOnce(() => {
          throw Error(`native leaked ${API_SECRET}`);
        }),
      close: jest.fn(),
    };
    const adapter = adapterFor({ apiSecret: undefined, signer: badSigner });
    for (let i = 0; i < 4; i++) {
      let caught: unknown;
      try {
        adapter.signCancel('100');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const text = inspect(caught, { showHidden: true });
      expect(text).not.toContain(API_SECRET);
      expect(text).not.toContain(API_KEY);
      expect((caught as Error).message).toBe('Gemini cancel signing failed');
    }
    adapter.close();
    expect(badSigner.close).not.toHaveBeenCalled();
  });

  it('supports signer: false to force pure-Node HMAC even when native addon exists', () => {
    nativeAddon.mockClear();
    const nativeSpy = jest.fn();
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      signGeminiPayload: nativeSpy,
    } as unknown as shared.NativeAddon);

    const adapter = adapterFor({ signer: false });
    const req = adapter.signOrder(baseOrder, baseSpec, 1);
    expect(nativeAddon).not.toHaveBeenCalled();
    expect(nativeSpy).not.toHaveBeenCalled();
    verifyHeaders(req, '/v1/prediction-markets/order');
    adapter.close();
    nativeAddon.mockReset();
  });

  it('supports both canonical 4-part and legacy 3-part outcome IDs plus TIF and makerOrCancel', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({ tif: 'immediate-or-cancel', makerOrCancel: true });
    const legacy = adapter.signOrder(
      { ...baseOrder, outcomeId: LEGACY_OUTCOME, price: 0.3, size: 1.5 },
      { ...baseSpec, outcomeId: LEGACY_OUTCOME },
      7,
    );
    expect(verifyHeaders(legacy, '/v1/prediction-markets/order')).toMatchObject({
      symbol: SYMBOL,
      outcome: 'yes',
      price: '0.3',
      quantity: '1.5',
      timeInForce: 'immediate-or-cancel',
      makerOrCancel: true,
    });
    adapter.close();
  });
});

describe('GeminiDirectAdapter nonce, validation and lifecycle', () => {
  it('enforces strict nonce monotonicity across flat, backward, and forward clocks', () => {
    nativeAddon.mockReturnValue(undefined);
    let clock = NOW;
    const adapter = adapterFor({ nowMs: () => clock });
    const n1 = decodePayload(adapter.signCancel('1').headers).nonce;
    const n2 = decodePayload(adapter.signCancel('1').headers).nonce;
    clock = NOW - 500; // clock moves backward
    const n3 = decodePayload(adapter.signCancel('1').headers).nonce;
    clock = NOW + 1000; // clock jumps forward
    const n4 = decodePayload(adapter.signCancel('1').headers).nonce;
    expect([n1, n2, n3, n4]).toEqual([NOW, NOW + 1, NOW + 2, NOW + 1000]);
    adapter.close();
  });

  it('sends the current second for time-based keys and rising milliseconds for incremental keys', () => {
    nativeAddon.mockReturnValue(undefined);
    let clock = NOW + 999;
    const nonces = (nonceMode?: 'incremental' | 'timestamp') => {
      const adapter = adapterFor({ nowMs: () => clock, nonceMode });
      const order = adapter.signOrder(baseOrder, baseSpec, 1);
      const cancel = adapter.signCancel('1');
      clock -= 2000; // A corrected clock must move a time-based nonce back too.
      const later = adapter.signCancel('1');
      clock += 2000;
      adapter.close();
      return [
        verifyHeaders(order, '/v1/prediction-markets/order').nonce,
        verifyHeaders(cancel, '/v1/prediction-markets/order/cancel').nonce,
        verifyHeaders(later, '/v1/prediction-markets/order/cancel').nonce,
      ];
    };
    const seconds = NOW / 1000;
    expect(nonces('timestamp')).toEqual([seconds, seconds, seconds - 2]);
    expect(nonces('incremental')).toEqual([NOW + 999, NOW + 1000, NOW + 1001]);
    expect(nonces()).toEqual(nonces('incremental'));

    for (const badNow of [-1, 0, 999, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const adapter = adapterFor({ nowMs: () => badNow, nonceMode: 'timestamp' });
      expect(() => adapter.signCancel('1')).toThrow('Gemini cancel signing failed');
      adapter.close();
    }
  });

  it('fails closed on unsafe clock values and nonce overflow at MAX_SAFE_INTEGER', () => {
    nativeAddon.mockReturnValue(undefined);
    for (const badNow of [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const adapter = adapterFor({ nowMs: () => badNow });
      expect(() => adapter.signCancel('1')).toThrow('Gemini cancel signing failed');
      adapter.close();
    }
    const maxAdapter = adapterFor({ nowMs: () => Number.MAX_SAFE_INTEGER });
    expect(decodePayload(maxAdapter.signCancel('1').headers).nonce).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => maxAdapter.signCancel('1')).toThrow('Gemini cancel signing failed');
    maxAdapter.close();
  });

  it('does not burn a nonce on invalid orders or cancels', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({ nowMs: () => NOW });
    expect(() => adapter.signOrder({ ...baseOrder, price: 0 }, baseSpec, 1)).toThrow(
      'Gemini order signing failed',
    );
    expect(() => adapter.signCancel('0')).toThrow('Gemini cancel signing failed');
    expect(decodePayload(adapter.signCancel('1').headers).nonce).toBe(NOW);
    adapter.close();
  });

  it('rejects bad credentials, options, origins, and leaked error details', () => {
    nativeAddon.mockReturnValue(undefined);
    const badOptions: unknown[] = [
      null,
      undefined,
      { ...baseOptions, apiKey: '' },
      { ...baseOptions, apiKey: 'has space' },
      { ...baseOptions, apiKey: `bad\r\n${API_KEY}` },
      { ...baseOptions, apiSecret: undefined },
      { ...baseOptions, apiSecret: '' },
      { ...baseOptions, apiSecret: `bad\n${API_SECRET}` },
      { ...baseOptions, apiSecret: 'x'.repeat(1025) },
      { ...baseOptions, account: ' leading' },
      { ...baseOptions, account: 'bad\u0000acct' },
      { ...baseOptions, tif: 'gtc' },
      ...['', 'seconds', 'Timestamp', null, 1, true, ['timestamp']].map((nonceMode) => ({
        ...baseOptions,
        nonceMode,
      })),
      { ...baseOptions, makerOrCancel: 'true' },
      { ...baseOptions, nowMs: 'not-a-fn' },
      { ...baseOptions, signer: {} },
      ...[
        'not-a-url',
        'http://api.gemini.com',
        'http://localhost.evil.test',
        'https://api.gemini.com/path',
        'https://u:p@api.gemini.com',
        'https://api.gemini.com?a=1',
        'https://api.gemini.com/#frag',
      ].map((origin) => ({ ...baseOptions, origin })),
    ];
    for (const opts of badOptions) {
      let caught: unknown;
      try {
        new GeminiDirectAdapter(opts as GeminiDirectAdapterOptions);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('Invalid Gemini credentials or options');
      const details = inspect(caught, { showHidden: true });
      expect(details).not.toContain(API_SECRET);
      expect(details).not.toContain(API_KEY);
    }
    for (const origin of [
      'http://127.0.0.1:8080',
      'http://localhost',
      'http://[::1]',
      'https://api.gemini.com',
    ]) {
      const adapter = adapterFor({ origin: `${origin}/` });
      expect(adapter.origin).toBe(origin);
      adapter.close();
    }
  });

  it('rejects adversarial order, spec, salt, and cancel boundary inputs', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    for (const badOrder of [
      null,
      undefined,
      new Array(2),
      { ...baseOrder, id: '' },
      { ...baseOrder, id: '..' },
      { ...baseOrder, id: 'a\nb' },
      { ...baseOrder, marketId: 'GEMI-BTC-2026' }, // missing gemi- prefix
      { ...baseOrder, marketId: OTHER_MARKET_ID }, // disagrees with outcome symbol
      { ...baseOrder, outcomeId: `GEMI:${SYMBOL}:maybe` },
      { ...baseOrder, side: 'hold' },
      ...[
        0,
        -0.5,
        1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MIN_VALUE,
        '0.42',
        null,
      ].map((price) => ({ ...baseOrder, price })),
      { ...baseOrder, price: 0.425 }, // off 0.01 tick
      ...[0, -1, 0.5, Number.MAX_VALUE, Number.NaN, Number.POSITIVE_INFINITY, '3', null].map(
        (size) => ({ ...baseOrder, size }),
      ),
    ]) {
      expect(() => adapter.signOrder(badOrder as DirectOrder, baseSpec, 1)).toThrow(
        'Gemini order signing failed',
      );
    }
    for (const badSpec of [
      null,
      { ...baseSpec, version: 2 },
      { ...baseSpec, venue: 'kalshi' },
      { ...baseSpec, marketId: OTHER_MARKET_ID },
      { ...baseSpec, outcomeId: OTHER_OUTCOME },
      { ...baseSpec, tickSize: '0' },
      { ...baseSpec, tickSize: '1' },
      { ...baseSpec, tickSize: '1e-2' },
      { ...baseSpec, minOrderSize: '0' },
      { ...baseSpec, minOrderSize: 'bad' },
    ]) {
      expect(() => adapter.signOrder(baseOrder, badSpec as MarketExecutionSpec, 1)).toThrow(
        'Gemini order signing failed',
      );
    }
    for (const badSalt of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => adapter.signOrder(baseOrder, baseSpec, badSalt)).toThrow(
        'Gemini order signing failed',
      );
    }
    for (const badId of [
      '',
      ' ',
      '0',
      '-1',
      '01',
      '1.5',
      ' 42',
      '42 ',
      '9007199254740992',
      'abc',
      null,
      42,
    ]) {
      expect(() => adapter.signCancel(badId as string)).toThrow('Gemini cancel signing failed');
    }
    adapter.close();
  });

  it('keeps credentials private and disables signOrder/signCancel after idempotent close', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    expect(Object.keys(adapter).sort()).toEqual(['origin', 'venue']);
    adapter.close();
    adapter.close();
    expect(() => adapter.signOrder(baseOrder, baseSpec, 1)).toThrow('Gemini adapter closed');
    expect(() => adapter.signCancel('4242')).toThrow('Gemini adapter closed');
  });
});

describe('GeminiDirectAdapter parseOrder and parseCancel (fail-closed, zero #pending)', () => {
  it('parses resting, partial fill, full fill, canceled, and unambiguous rejection receipts', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    expect(adapter.parseOrder(response(rawReceipt()), baseOrder)).toEqual({
      accepted: true,
      venueOrderId: '4242',
    });

    expect(
      adapter.parseOrder(
        response(
          rawReceipt({
            orderId: '4243',
            status: 'filled',
            quantity: '3',
            filledQuantity: '3',
            remainingQuantity: '0',
            avgExecutionPrice: '0.415',
          }),
        ),
        baseOrder,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '4243',
      fills: [{ fillId: '4243', size: 3, price: 0.415 }],
    });

    // Exact decimal arithmetic: 0.1 + 0.2 <= 0.3 without float drift.
    expect(
      adapter.parseOrder(
        response(
          rawReceipt({
            status: 'partially_filled',
            quantity: '0.3',
            filledQuantity: '0.1',
            remainingQuantity: '0.2',
            avgExecutionPrice: '0.41',
          }),
        ),
        { ...baseOrder, size: 0.3 },
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '4242',
      fills: [{ fillId: '4242', size: 0.1, price: 0.41 }],
    });

    // Exact BigInt equality accepts canonical trailing zeros on quantity, price, and avgExecutionPrice.
    expect(
      adapter.parseOrder(
        response(
          rawReceipt({
            status: 'filled',
            quantity: '3.00',
            price: '0.4200',
            filledQuantity: '3.000',
            remainingQuantity: '0.0',
            avgExecutionPrice: '0.4200',
          }),
        ),
        baseOrder,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '4242',
      fills: [{ fillId: '4242', size: 3, price: 0.42 }],
    });

    // Sell fill at or above submitted limit price is accepted.
    expect(
      adapter.parseOrder(
        response(
          rawReceipt({
            orderId: '4244',
            symbol: OTHER_SYMBOL,
            side: 'sell',
            outcome: 'no',
            status: 'filled',
            quantity: '2.0',
            price: '0.550',
            filledQuantity: '2',
            remainingQuantity: '0',
            avgExecutionPrice: '0.56',
          }),
        ),
        otherOrder,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '4244',
      fills: [{ fillId: '4244', size: 2, price: 0.56 }],
    });

    for (const zeroFillAvg of [undefined, null, '0', '0.00']) {
      expect(
        adapter.parseOrder(
          response(
            rawReceipt({
              status: 'cancelled',
              filledQuantity: '0',
              remainingQuantity: '0',
              ...(zeroFillAvg !== undefined ? { avgExecutionPrice: zeroFillAvg } : {}),
            }),
          ),
          baseOrder,
        ),
      ).toEqual({ accepted: false, venueOrderId: '4242' });
    }

    expect(
      adapter.parseOrder(response({ status: 'rejected', symbol: SYMBOL, side: 'buy' }), baseOrder),
    ).toEqual({ accepted: false });

    adapter.close();
  });

  it('never swallows malformed JSON, HTTP errors, missing avgExecutionPrice, or mismatched order', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    const badResponses = [
      response(rawReceipt(), 400),
      response(rawReceipt(), 500),
      { status: 200, body: Buffer.from('{') },
      { status: 200, body: Buffer.alloc(0) },
      response(null),
      response([]),
      response({}),
      response(rawReceipt({ error: 'boom' })),
      response(rawReceipt({ orderId: 0 })),
      response(rawReceipt({ orderId: -1 })),
      response(rawReceipt({ orderId: '01' })),
      response(rawReceipt({ status: 'unknown' })),
      response(rawReceipt({ symbol: OTHER_SYMBOL })), // mismatches passed order
      response(rawReceipt({ side: 'sell' })), // mismatches passed order
      response(rawReceipt({ outcome: 'no' })), // mismatches passed order
      response(rawReceipt({ orderType: 'stop-limit' })),
      response(rawReceipt({ quantity: '0' })),
      response(rawReceipt({ quantity: '1e2' })),
      response(rawReceipt({ filledQuantity: '1' })), // missing avgExecutionPrice
      response(rawReceipt({ filledQuantity: '1', avgExecutionPrice: '1.2' })),
      response(rawReceipt({ filledQuantity: '4', avgExecutionPrice: '0.42' })), // filled > qty
      response(
        rawReceipt({
          status: 'filled',
          filledQuantity: '2',
          remainingQuantity: '1',
          avgExecutionPrice: '0.42',
        }),
      ),
      response(rawReceipt({ status: 'rejected', orderId: 4242 })),
      response(rawReceipt({ status: 'rejected', filledQuantity: '1' })),
      response(rawReceipt({ status: 'rejected', remainingQuantity: '1' })),
      response(rawReceipt({ status: 'rejected', avgExecutionPrice: '0.4' })),
      response(rawReceipt({ createdAt: 'not-a-date' })),
      // [P1] #1: receipt quantity/price must match submitted order via exact BigInt comparison.
      response(rawReceipt({ quantity: '2.9999' })),
      response(rawReceipt({ quantity: '3.0001' })),
      response(rawReceipt({ quantity: '0.3' })),
      response(rawReceipt({ price: '0.4199' })),
      response(rawReceipt({ price: '0.4201' })),
      response(rawReceipt({ price: '0.42000000000000004' })),
      response(rawReceipt({ status: 'rejected', quantity: '2' })),
      response(rawReceipt({ status: 'rejected', price: '0.41' })),
      response(rawReceipt({ status: 'rejected', quantity: 'bad' })),
      response(rawReceipt({ status: 'rejected', price: 'bad' })),
      // [P1] #2: canceled/expired with zero fill and non-zero/malformed avgExecutionPrice is contradictory.
      response(rawReceipt({ status: 'canceled', filledQuantity: '0', avgExecutionPrice: '0.41' })),
      response(
        rawReceipt({ status: 'cancelled', filledQuantity: '0', avgExecutionPrice: '0.0001' }),
      ),
      response(rawReceipt({ status: 'expired', filledQuantity: '0', avgExecutionPrice: '0.01' })),
      response(rawReceipt({ status: 'canceled', filledQuantity: '0', avgExecutionPrice: 0.41 })),
      response(rawReceipt({ status: 'expired', filledQuantity: '0', avgExecutionPrice: 'bad' })),
      // [P1] #3: buy fill avgExecutionPrice must be <= submitted limit price (exact BigInt).
      response(
        rawReceipt({
          status: 'partially_filled',
          filledQuantity: '1',
          remainingQuantity: '2',
          avgExecutionPrice: '0.4201',
        }),
      ),
      response(
        rawReceipt({
          status: 'filled',
          filledQuantity: '3',
          remainingQuantity: '0',
          avgExecutionPrice: '0.42000000000000004',
        }),
      ),
      response(
        rawReceipt({
          status: 'canceled',
          filledQuantity: '1',
          remainingQuantity: '0',
          avgExecutionPrice: '0.43',
        }),
      ),
      // [P1] #4: partially_filled/partially-filled requires strictly 0 < filledQuantity < submittedQuantity.
      response(rawReceipt({ status: 'partially_filled', filledQuantity: '0' })),
      response(rawReceipt({ status: 'partially-filled', filledQuantity: '0' })),
      response(
        rawReceipt({
          status: 'partially_filled',
          filledQuantity: '3',
          remainingQuantity: '0',
          avgExecutionPrice: '0.42',
        }),
      ),
      response(
        rawReceipt({
          status: 'partially-filled',
          filledQuantity: '3',
          remainingQuantity: '0',
          avgExecutionPrice: '0.42',
        }),
      ),
    ];
    for (const bad of badResponses) {
      expect(() => adapter.parseOrder(bad, baseOrder)).toThrow('Invalid venue response');
    }

    // [P1] #3: sell fill avgExecutionPrice must be >= submitted limit price (exact BigInt).
    for (const badSellAvg of ['0.5499', '0.54999999999999999', '0.54']) {
      expect(() =>
        adapter.parseOrder(
          response(
            rawReceipt({
              symbol: OTHER_SYMBOL,
              side: 'sell',
              outcome: 'no',
              status: 'filled',
              quantity: '2',
              price: '0.55',
              filledQuantity: '2',
              remainingQuantity: '0',
              avgExecutionPrice: badSellAvg,
            }),
          ),
          otherOrder,
        ),
      ).toThrow('Invalid venue response');
    }
    adapter.close();
  });

  it('never swallows malformed JSON or error status in parseCancel', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    expect(adapter.parseCancel(response({ result: 'ok' }))).toBe(true);
    expect(adapter.parseCancel(response({ result: 'ok' }), '4242')).toBe(true);
    expect(
      adapter.parseCancel(
        response({ result: 'ok', status: 'canceled', orderId: 4242, remainingQuantity: '0' }),
        '4242',
      ),
    ).toBe(true);
    expect(adapter.parseCancel(response({ result: 'ok', orderId: '4242' }), '4242')).toBe(true);
    expect(adapter.parseCancel(response({ orderId: 4242, status: 'cancelled' }))).toBe(true);
    expect(adapter.parseCancel(response({ orderId: '4242', status: 'canceled' }), '4242')).toBe(
      true,
    );
    expect(adapter.parseCancel(response({ result: 'error' }))).toBe(false);
    expect(adapter.parseCancel(response({ error: 'OrderNotFound' }))).toBe(false);
    expect(adapter.parseCancel(response({ orderId: 4242, status: 'filled' }), '4242')).toBe(false);
    expect(adapter.parseCancel(response({ orderId: 4242, status: 'open' }), '4242')).toBe(false);

    for (const bad of [
      response({ result: 'ok' }, 403),
      response({ result: 'ok' }, 500),
      { status: 200, body: Buffer.from('{') },
      { status: 200, body: Buffer.alloc(0) },
      response(null),
      response([]),
      response({}),
      response({ result: 'maybe' }),
      response({ status: 'cancelled' }), // missing orderId
      response({ result: 'ok', error: 'OrderNotFound' }),
      response({ result: 'ok', error: 123 }),
      response({ result: 'ok', error: null }),
      response({ result: 'ok', status: 'open' }),
      // [P1] #5: validate status, orderId, result, and contradictory fields even when result === 'ok'.
      response({ result: 'ok', status: 123, orderId: 0 }),
      response({ result: 'ok', status: 123 }),
      response({ result: 'ok', orderId: 0 }),
      response({ result: 'ok', orderId: -1 }),
      response({ result: 'ok', orderId: '04242' }),
      response({ result: 'ok', orderId: null }),
      response({ result: 'ok', remainingQuantity: '1' }),
      response({ result: 'ok', success: false }),
      response({ result: 'ok', ok: false }),
      response({ result: 'ok', canceled: false }),
      response({ result: 'ok', cancelled: false }),
      response({ result: 'ok', filledQuantity: '0', avgExecutionPrice: '0.41' }),
      response({ result: 123, status: 'canceled', orderId: 4242 }),
      response({ result: 'error', status: 'canceled', orderId: 4242 }),
      response({ error: 'OrderNotFound', status: 123 }),
    ]) {
      expect(() => adapter.parseCancel(bad)).toThrow('Invalid venue response');
    }

    // [P1] #6: returned orderId must match requested orderId (canonical positive safe-integer equality).
    for (const [body, requestedId] of [
      [{ result: 'ok', orderId: 4243 }, '4242'],
      [{ result: 'ok', orderId: '4243' }, '4242'],
      [{ orderId: 4243, status: 'canceled' }, '4242'],
      [{ orderId: '4243', status: 'cancelled' }, '4242'],
      [{ result: 'ok', orderId: '04242' }, '4242'],
      [{ result: 'error', orderId: 4243 }, '4242'],
      [{ result: 'ok', orderId: 4242 }, '04242'],
      [{ result: 'ok', orderId: 4242 }, '9007199254740992'],
    ] as const) {
      expect(() => adapter.parseCancel(response(body), requestedId)).toThrow(
        'Invalid venue response',
      );
    }
    adapter.close();
  });

  it('holds zero #pending state across arbitrary transport failures', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    for (let i = 0; i < 500; i++) {
      adapter.signOrder({ ...baseOrder, id: `lost-${i}` }, baseSpec, i);
    }
    // Out-of-order receipt for otherOrder still matches cleanly via pass-through `order`.
    expect(
      adapter.parseOrder(
        response(
          rawReceipt({
            orderId: 9001,
            symbol: OTHER_SYMBOL,
            side: 'sell',
            outcome: 'no',
            quantity: '2',
            remainingQuantity: '2',
            price: '0.55',
          }),
        ),
        otherOrder,
      ),
    ).toEqual({ accepted: true, venueOrderId: '9001' });
    adapter.close();
  });
});

it('places, cancels, and preserves unknown WAL reservations in DirectSession', async () => {
  nativeAddon.mockReturnValue(undefined);
  const adapter = adapterFor() satisfies VenueDirectAdapter;
  const specKeys = generateKeyPairSync('ed25519');
  const leaseClient = new DirectLeaseClient({
    baseUrl: 'https://exec.example',
    wallNow: () => NOW,
    monotonicNow: () => 0,
    fetchFn: async () =>
      Response.json(
        {
          success: true,
          data: {
            leaseId: 'lease-gemi',
            leaseTag: 1,
            epoch: 1,
            expiresAt: new Date(NOW + 60_000).toISOString(),
            serverNowMs: NOW,
          },
        },
        { status: 201 },
      ),
  });
  const engine = new DirectEngine({ leaseClient, accountId: 'acct-gemi' });
  await engine.acquire({
    venue: adapter.venue,
    ttlSec: 60,
    exposureSlice: 10,
    filledSlice: 10,
    idempotencyKey: 'lease-gemi',
  });

  const request = jest
    .fn<VenueTransport['request']>()
    .mockRejectedValueOnce(Error('socket hang up'))
    .mockResolvedValueOnce(response(rawReceipt({ orderId: 7777 })))
    .mockResolvedValueOnce(response({ result: 'ok' }))
    .mockResolvedValueOnce(response({ result: 'ok', orderId: 8888 }))
    .mockResolvedValueOnce(response({ status: 'rejected' }))
    .mockResolvedValueOnce({ status: 500, body: Buffer.from('not-json') });

  const pool = new WarmVenuePool({
    allowedOrigins: [adapter.origin],
    transport: { request, async warmup() {}, close() {} },
  });

  function signedSpec(payload: MarketExecutionSpec) {
    const canonical = JSON.stringify(payload, Object.keys(payload).sort());
    const sig = sign(
      null,
      Buffer.from(`predictefy.direct.market-spec.v1\n${canonical}`),
      specKeys.privateKey,
    ).toString('base64url');
    return { payload, kid: 'k1', alg: 'Ed25519' as const, sig };
  }

  const otherSpec: MarketExecutionSpec = {
    ...baseSpec,
    marketId: OTHER_MARKET_ID,
    outcomeId: OTHER_OUTCOME,
  };

  const dir = mkdtempSync(join(tmpdir(), 'direct-gemini-'));
  const wal = new DirectWal(join(dir, 'orders'));
  const session = new DirectSession({
    engine,
    adapter,
    pool,
    wal,
    nowMs: () => NOW,
    dropCopies: { enqueue() {} },
    marketSpecs: {
      get: (_, marketId) => signedSpec(marketId === OTHER_MARKET_ID ? otherSpec : baseSpec),
      keysByKid: new Map([['k1', specKeys.publicKey]]),
    },
    killSwitch: () => ({
      halts: [],
      breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
    }),
  });

  try {
    // Transport error leaves reservation held in WAL.
    await expect(session.placeOrder(otherOrder)).rejects.toThrow('Venue outcome unknown');
    expect(wal.hasReservation('lease-gemi', otherOrder.id)).toBe(true);

    // Accepted placement stores venueOrderId and cancels cleanly.
    expect(await session.placeOrder(baseOrder)).toEqual({
      accepted: true,
      venueOrderId: '7777',
    });
    expect(await session.cancelOrder('7777')).toBe(true);
    const cancelCall = request.mock.calls[2]?.[0];
    expect(cancelCall?.path).toBe('/v1/prediction-markets/order/cancel');
    expect(cancelCall?.body).toBe('');
    expect(decodePayload(cancelCall!.headers!)).toMatchObject({
      request: '/v1/prediction-markets/order/cancel',
      orderId: 7777,
    });

    // Cancel receipt for a different orderId is rejected by DirectSession pass-through.
    await expect(session.cancelOrder('7777')).rejects.toThrow('Cancellation failed');

    // Unambiguous rejection releases reservation.
    expect(await session.placeOrder({ ...baseOrder, id: 'rejected-1' })).toEqual({
      accepted: false,
    });
    expect(wal.hasReservation('lease-gemi', 'rejected-1')).toBe(false);

    // 500 malformed body keeps reservation held (never swallowed).
    await expect(session.placeOrder({ ...baseOrder, id: 'error-500' })).rejects.toThrow(
      'Venue outcome unknown',
    );
    expect(wal.hasReservation('lease-gemi', 'error-500')).toBe(true);

    // Out-of-order batch relies on per-request `order` pass-through (zero #pending).
    request
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return response(rawReceipt({ orderId: 8001 }));
      })
      .mockResolvedValueOnce(
        response(
          rawReceipt({
            orderId: 8002,
            symbol: OTHER_SYMBOL,
            side: 'sell',
            outcome: 'no',
            quantity: '2',
            remainingQuantity: '2',
            price: '0.55',
          }),
        ),
      );
    const batchResults = await session.placeOrderBatch([
      { ...baseOrder, id: 'batch-1' },
      { ...otherOrder, id: 'batch-2' },
    ]);
    expect(batchResults).toEqual([
      { accepted: true, venueOrderId: '8001' },
      { accepted: true, venueOrderId: '8002' },
    ]);
  } finally {
    session.close();
    adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
