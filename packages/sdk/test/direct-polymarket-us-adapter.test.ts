import { describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as shared from '../src/direct-transport/adapters/shared.js';
import { DirectEngine, DirectLeaseClient } from '../src/direct/index.js';
import type {
  DirectOrder,
  MarketExecutionSpec,
  VenueDirectAdapter,
  VenueTransport,
} from '../src/direct-transport/index.js';
import type { PolymarketUsDirectAdapterOptions } from '../src/venue-accounts/index.js';

// Exercise the fallback even on machines that have the optional binary installed.
const nativeAddon = jest.fn<typeof shared.nativeAddon>();
jest.unstable_mockModule('../src/direct-transport/adapters/shared.js', () => ({
  ...shared,
  nativeAddon,
}));
const { PolymarketUsDirectAdapter, buildPolymarketUsAuthHeaders } =
  await import('../src/venue-accounts/index.js');
const { DirectSession, DirectWal, WarmVenuePool } =
  await import('../src/direct-transport/index.js');

const now = 1786380000000;
const keys = generateKeyPairSync('ed25519');
const seed = keys.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
const publicBytes = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const options = { apiKeyId: 'test-key', apiSecretKey: seed.toString('base64'), nowMs: () => now };
const adapterFor = (extra: Partial<PolymarketUsDirectAdapterOptions> = {}) =>
  new PolymarketUsDirectAdapter({ ...options, ...extra });
const order: DirectOrder = {
  id: 'client-id',
  marketId: 'market',
  outcomeId: 'market:long',
  side: 'buy',
  price: 0.42,
  size: 3,
};
const other = { marketId: 'second', outcomeId: 'second:short' };
const otherOrder = { ...order, ...other, id: 'second-id' };
const spec: MarketExecutionSpec = {
  version: 1,
  venue: 'polymarket_us',
  marketId: order.marketId,
  outcomeId: order.outcomeId,
  exchangeContract: null,
  tickSize: '0.01',
  minOrderSize: '1',
  feeRateBps: 0,
  negRisk: false,
  takerDelayMs: 0,
  issuedAtMs: now,
  expiresAtMs: now + 60000,
  specSeq: 1,
};
const response = (value: unknown, status = 200) => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
});
const accepted = {
  id: 'venue-id',
  marketSlug: order.marketId,
  state: 'ORDER_STATE_NEW',
  leavesQuantity: 3,
};
const filled = {
  ...accepted,
  state: 'ORDER_STATE_FILLED',
  intent: 'ORDER_INTENT_BUY_SHORT',
  cumQuantity: 3,
  leavesQuantity: 0,
  avgPx: { value: '0.900', currency: 'USD' },
};
const rejected = { state: 'ORDER_STATE_REJECTED', cumQuantity: 0, leavesQuantity: 0 };

function verifyPost(
  request: ReturnType<InstanceType<typeof PolymarketUsDirectAdapter>['signOrder']>,
  path: string,
) {
  expect(request.method).toBe('POST');
  expect(request.path).toBe(path);
  expect(request.headers).toEqual({
    accept: 'application/json',
    'content-type': 'application/json',
    ...buildPolymarketUsAuthHeaders(options.apiKeyId, options.apiSecretKey, 'POST', path, now),
  });
  expect(
    verify(
      null,
      Buffer.from(`${now}POST${path}`),
      keys.publicKey,
      Buffer.from(request.headers['X-PM-Signature'], 'base64'),
    ),
  ).toBe(true);
}

describe('Polymarket US direct signing', () => {
  it('matches the Rust exec-core POST /v1/orders golden vector', () => {
    const adapter = adapterFor({
      apiSecretKey: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64'),
      nowMs: () => 1_700_000_000_000,
    });
    expect(adapter.signOrder(order, spec, 1).headers['X-PM-Signature']).toBe(
      'Vxgwmsszqmcutr+AgdAgArkRnI2wWZTdMSAm5YfoCsHvQa5Louhtsrb3Nvj5lZaigKer73ljQczjLRUXuGpYCA==',
    );
    adapter.close();
  });

  it.each<[DirectOrder['side'], string, string, string]>([
    ['buy', 'long', 'ORDER_INTENT_BUY_LONG', '0.420'],
    ['sell', 'long', 'ORDER_INTENT_SELL_LONG', '0.430'],
    ['buy', 'short', 'ORDER_INTENT_BUY_SHORT', '0.580'],
    ['sell', 'short', 'ORDER_INTENT_SELL_SHORT', '0.570'],
  ])('rounds a %s %s limit without worsening its price', (side, outcome, intent, value) => {
    const adapter = adapterFor();
    expect(adapter.venue).toBe('polymarket_us');
    expect(adapter.origin).toBe('https://api.polymarket.us');
    const outcomeId = 'market:' + outcome;
    const request = adapter.signOrder(
      { ...order, side, outcomeId, price: 0.426 },
      { ...spec, outcomeId },
      1,
    );
    verifyPost(request, '/v1/orders');
    expect(JSON.parse(request.body)).toEqual({
      marketSlug: 'market',
      intent,
      type: 'ORDER_TYPE_LIMIT',
      price: { value, currency: 'USD' },
      quantity: 3,
      tif: 'TIME_IN_FORCE_GOOD_TILL_CANCEL',
      manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
    });
    adapter.close();
  });

  it.each(['TIME_IN_FORCE_IMMEDIATE_OR_CANCEL', 'TIME_IN_FORCE_FILL_OR_KILL'] as const)(
    'supports %s and a verified 64-byte keypair',
    (tif) => {
      const adapter = adapterFor({
        apiSecretKey: Buffer.concat([seed, publicBytes]).toString('base64'),
        tif,
      });
      const request = adapter.signOrder(
        { ...order, price: 0.421 },
        { ...spec, tickSize: '0.001' },
        0,
      );
      expect(JSON.parse(request.body)).toMatchObject({ tif, price: { value: '0.421' } });
      verifyPost(request, '/v1/orders');
    },
  );

  it('rejects bad credentials, options and unsafe origins', () => {
    for (const extra of [
      { apiKeyId: '' },
      { apiKeyId: 'a\rb' },
      { apiSecretKey: undefined },
      { apiSecretKey: 'x' },
      { apiSecretKey: options.apiSecretKey + ' ' },
      { apiSecretKey: Buffer.alloc(64).toString('base64') },
      { tif: 'gtc' },
      ...[0, -1, 0.5, NaN, Infinity, Number.MAX_VALUE, '30000', null].map((pendingSlugTtlMs) => ({
        pendingSlugTtlMs,
      })),
      ...[
        'not-url',
        'http://example.org',
        'http://localhost.example.org',
        'https://example.org/path',
        'https://u:p@example.org',
        'https://example.org?x=1',
        'https://example.org/#a',
      ].map((origin) => ({ origin })),
    ])
      expect(() => adapterFor(extra as Partial<PolymarketUsDirectAdapterOptions>)).toThrow(
        /Invalid Polymarket US/,
      );
    for (const origin of [
      'http://127.0.0.1:8000',
      'http://localhost',
      'http://[::1]',
      'https://example.org',
    ]) {
      expect(adapterFor({ origin: origin + '/' }).origin).toBe(origin);
    }
  });

  it('fails closed on invalid orders, specs, salts and timestamps', () => {
    const adapter = adapterFor();
    for (const bad of [
      null,
      new Array(2),
      { id: '' },
      { id: '..' },
      { id: 'a\nb' },
      { marketId: ' ' },
      { side: 'hold' },
      { outcomeId: 'market:yes' },
      { outcomeId: 'other:short' },
      ...[0, -1, 0.009, 0.991, Infinity, NaN, Number.MIN_VALUE, '0.42', null].map((price) => ({
        price,
      })),
      ...[0, -1, 1.1, Number.MAX_VALUE, NaN, '3', null].map((size) => ({ size })),
    ]) {
      const input = bad === null || Array.isArray(bad) ? bad : { ...order, ...bad };
      const market = { ...spec, outcomeId: (input as DirectOrder | null)?.outcomeId ?? '' };
      expect(() => adapter.signOrder(input as DirectOrder, market, 1)).toThrow(/signing failed/);
    }
    for (const bad of [
      { version: 2 },
      { venue: 'polymarket' },
      { marketId: 'other' },
      { outcomeId: 'market:short' },
      { minOrderSize: '4' },
      ...['0', '-1', '1', '0.0001', '0.01000000000000000001', '1e-2', ' ', 0.01, null].map(
        (tickSize) => ({ tickSize }),
      ),
    ])
      expect(() =>
        adapter.signOrder(order, { ...spec, ...bad } as MarketExecutionSpec, 1),
      ).toThrow();
    for (const bad of [-1, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => adapter.signOrder(order, spec, bad)).toThrow();
      expect(() => adapterFor({ nowMs: () => bad }).signOrder(order, spec, 1)).toThrow();
    }
  });

  it('borrows a signer and signs the encoded cancel pathname', () => {
    const signer = {
      signRequest: jest.fn((timestamp: number, method: string, path: string) => ({
        accessKey: options.apiKeyId,
        timestamp: String(timestamp),
        signature: sign(
          null,
          Buffer.from(`${timestamp}${method}${path}`),
          keys.privateKey,
        ).toString('base64'),
      })),
      close: jest.fn(),
    };
    const adapter = adapterFor({ apiSecretKey: undefined, signer });
    verifyPost(adapter.signOrder(order, spec, 1), '/v1/orders');
    const cancel = adapter.signCancel('a/b?c', 'market');
    verifyPost(cancel, '/v1/order/a%2Fb%3Fc/cancel');
    expect(signer.signRequest.mock.calls).toEqual([
      [now, 'POST', '/v1/orders'],
      [now, 'POST', cancel.path],
    ]);
    expect(JSON.parse(cancel.body)).toEqual({ marketSlug: 'market' });
    signer.signRequest.mockReturnValueOnce({
      accessKey: 'wrong',
      timestamp: String(now),
      signature: cancel.headers['X-PM-Signature'],
    });
    expect(() => adapter.signCancel('v', 'market')).toThrow();
    adapter.close();
    adapter.close();
    expect(signer.close).not.toHaveBeenCalled();
  });

  it('constructs and closes a cached native signer once', () => {
    const construct = jest.fn();
    const close = jest.fn();
    const signRequest = jest.fn(() => ({
      accessKey: options.apiKeyId,
      timestamp: String(now),
      signature: Buffer.alloc(64).toString('base64'),
    }));
    nativeAddon.mockReturnValueOnce({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      PolymarketUsSigner: class {
        constructor(id: string, secret: string | Uint8Array) {
          construct(id, secret);
        }
        signRequest = signRequest;
        close = close;
      },
    });
    const adapter = adapterFor();
    adapter.signOrder(order, spec, 1);
    adapter.signCancel('v', 'market');
    expect(construct.mock.calls).toEqual([[options.apiKeyId, options.apiSecretKey]]);
    expect(signRequest).toHaveBeenCalledTimes(2);
    adapter.close();
    adapter.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps credentials private and disables both operations after close', () => {
    const adapter = adapterFor();
    expect(Object.keys(adapter).sort()).toEqual(['origin', 'venue']);
    adapter.parseOrder(response(accepted));
    adapter.close();
    adapter.close();
    expect(() => adapter.signOrder(order, spec, 1)).toThrow('Polymarket US adapter closed');
    expect(() => adapter.signCancel(accepted.id)).toThrow('Polymarket US adapter closed');
  });
});

describe('Polymarket US receipts', () => {
  it('remembers a resting order and rejects unknown or invalid cancel arguments', () => {
    const adapter = adapterFor();
    expect(adapter.parseOrder(response({ order: accepted }, 201))).toEqual({
      accepted: true,
      venueOrderId: accepted.id,
    });
    const cancel = adapter.signCancel(accepted.id);
    verifyPost(cancel, '/v1/order/venue-id/cancel');
    expect(cancel.body).toEqual(JSON.stringify({ marketSlug: 'market' }));
    expect(() => adapter.signCancel('unknown')).toThrow();
    for (const id of ['', ' ', '.', '..', 'a\nb', 'a\u0000b', '\ud800']) {
      expect(() => adapter.signCancel(id, 'market')).toThrow();
      expect(() => adapter.signCancel(accepted.id, id)).toThrow();
    }
  });

  it('expires an abandoned signature before matching a later ID-only receipt', () => {
    let time = now;
    const adapter = adapterFor({ nowMs: () => time, pendingSlugTtlMs: 100 });
    adapter.signOrder(order, spec, 1); // Transport failed, so parseOrder never ran.
    time += 101;
    adapter.signOrder(otherOrder, { ...spec, ...other }, 2);
    adapter.parseOrder(response({ id: 'v2' }));
    expect(JSON.parse(adapter.signCancel('v2').body)).toEqual({ marketSlug: 'second' });
  });

  it('expires stale hints on receipt even without another signature', () => {
    let time = now;
    const adapter = adapterFor({ nowMs: () => time });
    adapter.signOrder(order, spec, 1);
    time += 30_001;
    adapter.parseOrder(response({ id: 'late' }));
    expect(() => adapter.signCancel('late')).toThrow();
  });

  it('uses the reported market and leaves the other market for an ID-only receipt', () => {
    const adapter = adapterFor();
    adapter.signOrder(order, spec, 1);
    adapter.signOrder(otherOrder, { ...spec, ...other }, 2);
    adapter.parseOrder(response({ id: 'v2', marketSlug: 'second' }));
    adapter.parseOrder(response({ id: 'v1' }));
    expect(JSON.parse(adapter.signCancel('v2').body)).toEqual({ marketSlug: 'second' });
    expect(JSON.parse(adapter.signCancel('v1').body)).toEqual({ marketSlug: 'market' });
  });

  it('does not guess the market for out-of-order ID-only receipts', () => {
    const adapter = adapterFor();
    adapter.signOrder(order, spec, 1);
    adapter.signOrder(otherOrder, { ...spec, ...other }, 2);
    adapter.parseOrder(response({ id: 'v2' }));
    adapter.parseOrder(response({ id: 'v1' }));
    expect(() => adapter.signCancel('v2')).toThrow();
    expect(() => adapter.signCancel('v1')).toThrow();
    expect(JSON.parse(adapter.signCancel('v2', 'second').body)).toEqual({ marketSlug: 'second' });
  });

  it('does not infer a market when the oldest in-flight signature overflows the window', () => {
    let time = now;
    const adapter = adapterFor({ nowMs: () => time });
    adapter.signOrder(order, spec, 1);
    for (let i = 0; i < 64; i++) {
      adapter.signOrder({ ...otherOrder, id: String(i) }, { ...spec, ...other }, i + 2);
    }
    adapter.parseOrder(response({ id: 'first' }));
    expect(() => adapter.signCancel('first')).toThrow();
    time += 30_001;
    adapter.signOrder(otherOrder, { ...spec, ...other }, 66);
    adapter.parseOrder(response({ id: 'fresh' }));
    expect(JSON.parse(adapter.signCancel('fresh').body)).toEqual({ marketSlug: 'second' });
  });

  it('evicts the least recently used slug at the account client limit', () => {
    const adapter = adapterFor();
    for (let i = 0; i < 4096; i++) adapter.parseOrder(response({ ...accepted, id: String(i) }));
    adapter.signCancel('0');
    adapter.parseOrder(response(accepted));
    expect(() => adapter.signCancel('1')).toThrow();
    expect(() => adapter.signCancel('0')).not.toThrow();
  });

  it('uses average or individual execution prices in the requested outcome', () => {
    const adapter = adapterFor();
    expect(adapter.parseOrder(response({ order: filled }))).toEqual({
      accepted: true,
      venueOrderId: filled.id,
      fills: [{ fillId: filled.id, size: 3, price: 0.1 }],
    });
    const receipt = {
      id: filled.id,
      executions: [
        {
          id: 'e1',
          type: 'EXECUTION_TYPE_PARTIAL_FILL',
          lastShares: '1',
          lastPx: { value: '0.88' },
          order: {
            ...filled,
            state: 'ORDER_STATE_PARTIALLY_FILLED',
            cumQuantity: 1,
            leavesQuantity: 2,
          },
        },
        {
          id: 'e2',
          type: 'EXECUTION_TYPE_FILL',
          lastShares: '2',
          lastPx: { value: '0.91' },
          order: filled,
        },
      ],
    };
    expect(adapter.parseOrder(response(receipt))).toEqual({
      accepted: true,
      venueOrderId: filled.id,
      fills: [
        { fillId: 'e1', size: 1, price: 0.12 },
        { fillId: 'e2', size: 2, price: 0.09 },
      ],
    });
    const duplicate = {
      ...receipt,
      executions: receipt.executions.map((item) => ({ ...item, id: 'repeat' })),
    };
    expect(() => adapter.parseOrder(response(duplicate))).toThrow('Invalid venue response');
    expect(
      adapter.parseOrder(response({ ...filled, intent: 'ORDER_INTENT_SELL_LONG' })).fills?.[0]
        ?.price,
    ).toBe(0.9);
  });

  it('only releases on an unambiguous rejection', () => {
    const adapter = adapterFor();
    expect(adapter.parseOrder(response({ order: rejected }))).toEqual({ accepted: false });
    expect(
      adapter.parseOrder(
        response({ executions: [{ type: 'EXECUTION_TYPE_REJECTED', order: rejected }] }),
      ),
    ).toEqual({ accepted: false });
    for (const value of [
      null,
      [],
      {},
      { id: '' },
      { id: '..' },
      { id: 'x', order: null },
      { id: 'x', order: accepted },
      { ...accepted, marketSlug: ' ' },
      { ...accepted, state: 'unknown' },
      { ...accepted, leavesQuantity: -1 },
      { ...rejected, cumQuantity: 1 },
      { ...rejected, leavesQuantity: 1 },
      { ...rejected, cumQuantity: null },
      { ...rejected, avgPx: { value: '0.2' } },
      { executions: [{ type: 'EXECUTION_TYPE_REJECTED', order: rejected, lastShares: 1 }] },
      { executions: [{ type: 'EXECUTION_TYPE_REJECTED', order: rejected, tradeId: 'trade' }] },
      { id: 'x', executions: [{ type: 'EXECUTION_TYPE_FILL', order: filled, lastShares: 1 }] },
      { ...rejected, executions: new Array(1) },
      { ...rejected, fills: [{ size: 1 }] },
      { id: 'x', cumQuantity: 1, order: rejected },
      { ...filled, avgPx: undefined, price: { value: '0.5' } },
      { ...filled, avgPx: { value: '0.9junk' } },
      { ...filled, intent: 'unknown' },
      { ...filled, leavesQuantity: 1 },
      { ...filled, cumQuantity: 0 },
      { ...filled, executions: [{ order: filled, type: 'EXECUTION_TYPE_FILL', lastShares: '3' }] },
    ])
      expect(() => adapter.parseOrder(response(value))).toThrow('Invalid venue response');
    for (const bad of [
      response(rejected, 400),
      response(accepted, 500),
      { status: 200, body: Buffer.from('{') },
    ]) {
      expect(() => adapter.parseOrder(bad)).toThrow('Invalid venue response');
    }
  });

  it('requires the empty JSON success receipt for cancellation', () => {
    const adapter = adapterFor();
    expect(adapter.parseCancel(response({}))).toBe(true);
    for (const bad of [
      response({}, 403),
      response({ error: 'failed' }),
      response([]),
      response(null),
      { status: 200, body: Buffer.alloc(0) },
    ])
      expect(adapter.parseCancel(bad)).toBe(false);
  });
});

it('places and cancels by exchange ID in DirectSession and preserves unknown reservations', async () => {
  const adapter = adapterFor() satisfies VenueDirectAdapter;
  const leaseClient = new DirectLeaseClient({
    baseUrl: 'https://exec.example',
    wallNow: () => now,
    monotonicNow: () => 0,
    fetchFn: async () =>
      Response.json(
        {
          success: true,
          data: {
            leaseId: 'lease',
            leaseTag: 1,
            epoch: 1,
            expiresAt: new Date(now + 60000).toISOString(),
            serverNowMs: now,
          },
        },
        { status: 201 },
      ),
  });
  const engine = new DirectEngine({ leaseClient, accountId: 'account' });
  await engine.acquire({
    venue: adapter.venue,
    ttlSec: 60,
    exposureSlice: 10,
    filledSlice: 10,
    idempotencyKey: 'lease',
  });
  const request = jest
    .fn<VenueTransport['request']>()
    .mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValueOnce(response({ id: 'exchange-id' }))
    .mockResolvedValueOnce(response({}))
    .mockResolvedValueOnce(response({ ...rejected, cumQuantity: 1 }))
    .mockResolvedValueOnce(response(rejected));
  const pool = new WarmVenuePool({
    allowedOrigins: [adapter.origin],
    transport: { request, async warmup() {}, close() {} },
  });
  function signedSpec(payload: MarketExecutionSpec) {
    const canonical = JSON.stringify(payload, Object.keys(payload).sort());
    const sig = sign(
      null,
      Buffer.from('predictefy.direct.market-spec.v1\n' + canonical),
      keys.privateKey,
    ).toString('base64url');
    return { payload, kid: 'test', alg: 'Ed25519' as const, sig };
  }
  const dir = mkdtempSync(join(tmpdir(), 'direct-pm-us-'));
  const wal = new DirectWal(join(dir, 'orders'));
  const session = new DirectSession({
    engine,
    adapter,
    pool,
    wal,
    nowMs: () => now,
    dropCopies: { enqueue() {} },
    marketSpecs: {
      get: (_, marketId) => signedSpec(marketId === other.marketId ? { ...spec, ...other } : spec),
      keysByKid: new Map([['test', keys.publicKey]]),
    },
    killSwitch: () => ({
      halts: [],
      breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
    }),
  });
  try {
    await expect(session.placeOrder(otherOrder)).rejects.toThrow('Venue outcome unknown');
    expect(wal.hasReservation('lease', otherOrder.id)).toBe(true);
    expect(await session.placeOrder(order)).toMatchObject({
      accepted: true,
      venueOrderId: 'exchange-id',
    });
    expect(await session.cancelOrder('exchange-id')).toBe(true);
    expect(request.mock.calls[2]?.[0]).toMatchObject({
      origin: adapter.origin,
      method: 'POST',
      path: '/v1/order/exchange-id/cancel',
      body: '{"marketSlug":"market"}',
    });
    await expect(session.placeOrder({ ...order, id: 'unknown' })).rejects.toThrow(
      'Venue outcome unknown',
    );
    expect(wal.hasReservation('lease', 'unknown')).toBe(true);
    expect(await session.placeOrder({ ...order, id: 'rejected' })).toMatchObject({
      accepted: false,
    });
    expect(wal.hasReservation('lease', 'rejected')).toBe(false);

    // Return the second ID first. Each dispatch still has its own signed order.
    request
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return response({ id: 'batch-a' });
      })
      .mockResolvedValueOnce(response({ id: 'batch-b' }));
    await session.placeOrderBatch([
      { ...order, id: 'batch-1' },
      { ...otherOrder, id: 'batch-2' },
    ]);
    expect(JSON.parse(adapter.signCancel('batch-a').body)).toEqual({ marketSlug: 'market' });
    expect(JSON.parse(adapter.signCancel('batch-b').body)).toEqual({ marketSlug: 'second' });
  } finally {
    session.close();
    adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
