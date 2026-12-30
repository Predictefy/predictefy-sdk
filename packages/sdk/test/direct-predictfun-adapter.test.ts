// direct-predictfun-adapter.test.ts - Wave 3 zero-hop PredictfunDirectAdapter tests.
import { describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SigningKey,
  TypedDataEncoder,
  Wallet,
  computeAddress,
  getAddress,
  verifyTypedData,
} from 'ethers';
import * as shared from '../src/direct-transport/adapters/shared.js';
import { DirectEngine, DirectLeaseClient } from '../src/direct/index.js';
import { NotSupportedError } from '../src/errors.js';
import type {
  DirectOrder,
  MarketExecutionSpec,
  VenueDirectAdapter,
  VenueResponse,
  VenueTransport,
} from '../src/direct-transport/index.js';
import type {
  PredictfunCtfOrderDomain,
  PredictfunCtfOrderInput,
  PredictfunCtfOrderSigner,
  PredictfunDirectAdapterOptions,
} from '../src/venue-accounts/predictfun.js';

// Force fallback control even on hosts where @predictefy/exec-core-node is installed.
const nativeAddon = jest.fn<typeof shared.nativeAddon>();
jest.unstable_mockModule('../src/direct-transport/adapters/shared.js', () => ({
  ...shared,
  nativeAddon,
}));

const {
  PREDICTFUN_API_URL,
  PREDICTFUN_CHAIN_ID,
  PREDICTFUN_CTF_EXCHANGE,
  PREDICTFUN_KNOWN_EXCHANGES,
  PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
  PREDICTFUN_ORDER_TYPES,
  PREDICTFUN_USDT_BSC,
  PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
  PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
  PredictfunDirectAdapter,
} = await import('../src/venue-accounts/predictfun.js');
const { DirectSession, DirectWal, WarmVenuePool } =
  await import('../src/direct-transport/index.js');

const NOW = 1_700_000_000_000;
const EXPIRATION = 4_102_444_800;
const PRIVATE_KEY_HEX = `0x${'11'.repeat(32)}`;
const ADDRESS = computeAddress(PRIVATE_KEY_HEX);
const OTHER_ADDRESS = computeAddress(`0x${'22'.repeat(32)}`);
const API_KEY = 'pf-api-key-test';
const AUTH_TOKEN = 'pf-jwt-token-test';
const TOKEN_ID = '123456789012345678901234567890';
const MARKET_ID = '42';
const SALT = 987_654;

const ETHERS_ORDER_TYPES = {
  Order: [...PREDICTFUN_ORDER_TYPES.Order],
};

const baseOptions: PredictfunDirectAdapterOptions = {
  apiKey: API_KEY,
  authToken: AUTH_TOKEN,
  address: ADDRESS,
  privateKeyHex: PRIVATE_KEY_HEX,
  expirationSec: EXPIRATION,
  nowMs: () => NOW,
  nativeSigner: false,
};

const baseOrder: DirectOrder = {
  id: 'pf-client-order-1',
  marketId: MARKET_ID,
  outcomeId: TOKEN_ID,
  side: 'buy',
  price: 0.42,
  size: 10,
};

const baseSpec: MarketExecutionSpec = {
  version: 1,
  venue: 'predictfun',
  marketId: MARKET_ID,
  outcomeId: TOKEN_ID,
  exchangeContract: PREDICTFUN_CTF_EXCHANGE,
  tickSize: '0.01',
  minOrderSize: '0.01',
  feeRateBps: 200,
  negRisk: false,
  takerDelayMs: 0,
  issuedAtMs: NOW - 1_000,
  expiresAtMs: NOW + 60_000,
  specSeq: 1,
  extra: { isYieldBearing: false },
};

function ok(body: unknown, status = 200): VenueResponse {
  return { status, body: Buffer.from(JSON.stringify(body), 'utf8') };
}

function adapterFor(extra: Partial<PredictfunDirectAdapterOptions> = {}) {
  return new PredictfunDirectAdapter({ ...baseOptions, ...extra });
}

function makeNativeSigner(
  keyHex = PRIVATE_KEY_HEX,
  hooks: {
    onSign?: () => void;
    onClose?: () => void;
    tamperDigest?: string;
    tamperSigner?: string;
    tamperSignature?: string;
    forceClosed?: boolean;
  } = {},
): {
  signer: PredictfunCtfOrderSigner;
  signOrder: jest.Mock<PredictfunCtfOrderSigner['signOrder']>;
  close: jest.Mock<() => void>;
} {
  const key = Buffer.from(keyHex.slice(-64), 'hex');
  const addr = computeAddress(new SigningKey(key));
  let closed = hooks.forceClosed ?? false;
  const close = jest.fn(() => {
    hooks.onClose?.();
    closed = true;
    key.fill(0);
  });
  const signOrder = jest.fn((domain: PredictfunCtfOrderDomain, order: PredictfunCtfOrderInput) => {
    if (closed) throw Error('SIGNER_CLOSED');
    hooks.onSign?.();
    const digest = TypedDataEncoder.hash(domain, ETHERS_ORDER_TYPES, order);
    const signature = new SigningKey(key).sign(digest).serialized;
    return {
      digest: hooks.tamperDigest ?? digest,
      signature: hooks.tamperSignature ?? signature,
      signer: hooks.tamperSigner ?? addr,
    };
  });
  const signer: PredictfunCtfOrderSigner = {
    get closed() {
      return closed;
    },
    get address() {
      return addr;
    },
    close,
    signOrder,
  };
  return { signer, signOrder, close };
}

describe('PredictfunDirectAdapter', () => {
  it('reuses canonical chain, USDT collateral, and all 4 BNB exchange constants', () => {
    expect(PREDICTFUN_CHAIN_ID).toBe(56);
    expect(PREDICTFUN_KNOWN_EXCHANGES).toEqual([
      PREDICTFUN_CTF_EXCHANGE,
      PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
      PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
      PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
    ]);
    expect(PREDICTFUN_USDT_BSC).toBe(getAddress('0x55d398326f99059fF775485246999027B3197955'));

    const adapter = adapterFor() satisfies VenueDirectAdapter;
    expect(adapter.venue).toBe('predictfun');
    expect(adapter.origin).toBe(PREDICTFUN_API_URL);
    adapter.close();
  });

  it.each([
    { label: 'CTF', negRisk: false, isYieldBearing: false, expected: PREDICTFUN_CTF_EXCHANGE },
    {
      label: 'NegRisk',
      negRisk: true,
      isYieldBearing: false,
      expected: PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
    },
    {
      label: 'YieldBearing',
      negRisk: false,
      isYieldBearing: true,
      expected: PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
    },
    {
      label: 'YieldBearingNegRisk',
      negRisk: true,
      isYieldBearing: true,
      expected: PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
    },
  ])(
    'signs valid EIP-712 BUY and SELL orders for $label exchange',
    ({ negRisk, isYieldBearing, expected }) => {
      const adapter = adapterFor({ isPostOnly: true });
      for (const side of ['buy', 'sell'] as const) {
        const order: DirectOrder = { ...baseOrder, id: `ord-${side}`, side };
        const spec: MarketExecutionSpec = {
          ...baseSpec,
          negRisk,
          exchangeContract: expected,
          extra: { isYieldBearing },
        };
        const req = adapter.signOrder(order, spec, SALT);
        expect(req.method).toBe('POST');
        expect(req.path).toBe('/v1/orders');
        expect(req.headers['x-api-key']).toBe(API_KEY);
        expect(req.headers['Authorization']).toBe(`Bearer ${AUTH_TOKEN}`);
        expect(req.headers['Content-Type']).toBe('application/json');
        expect(req.headers['content-length']).toBeUndefined();

        const payload = JSON.parse(req.body);
        expect(payload.data.strategy).toBe('LIMIT');
        expect(payload.data.isPostOnly).toBe(true);
        expect(payload.data.pricePerShare).toBe('420000000000000000');

        const signed = payload.data.order;
        expect(signed.salt).toBe(String(SALT));
        expect(signed.maker).toBe(ADDRESS);
        expect(signed.signer).toBe(ADDRESS);
        expect(signed.tokenId).toBe(TOKEN_ID);
        expect(signed.side).toBe(side === 'buy' ? 0 : 1);
        expect(signed.signatureType).toBe(0);
        expect(signed.nonce).toBe('0');
        expect(signed.feeRateBps).toBe('200');
        expect(signed.expiration).toBe(String(EXPIRATION));
        expect(signed.makerAmount).toBe(
          side === 'buy' ? '4200000000000000000' : '10000000000000000000',
        );
        expect(signed.takerAmount).toBe(
          side === 'buy' ? '10000000000000000000' : '4200000000000000000',
        );

        const { signature, ...unsigned } = signed;
        const domain = {
          name: 'predict.fun CTF Exchange',
          version: '1',
          chainId: PREDICTFUN_CHAIN_ID,
          verifyingContract: expected,
        };
        const recovered = verifyTypedData(domain, ETHERS_ORDER_TYPES, unsigned, signature);
        expect(getAddress(recovered)).toBe(ADDRESS);
      }
      adapter.close();
    },
  );

  it('supports spec.exchangeContract === null and spec.extra.tokenId override', () => {
    const adapter = adapterFor();
    const spec: MarketExecutionSpec = {
      ...baseSpec,
      outcomeId: 'outcome-label',
      exchangeContract: null,
      negRisk: true,
      extra: { isYieldBearing: true, tokenId: TOKEN_ID },
    };
    const req = adapter.signOrder({ ...baseOrder, outcomeId: 'outcome-label' }, spec, SALT);
    const payload = JSON.parse(req.body);
    const { signature, ...unsigned } = payload.data.order;
    const recovered = verifyTypedData(
      {
        name: 'predict.fun CTF Exchange',
        version: '1',
        chainId: 56,
        verifyingContract: PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
      },
      ETHERS_ORDER_TYPES,
      unsigned,
      signature,
    );
    expect(getAddress(recovered)).toBe(ADDRESS);
    expect(unsigned.tokenId).toBe(TOKEN_ID);
    adapter.close();
  });

  it('rejects invalid credentials/options without leaking secrets', () => {
    const cases: Partial<PredictfunDirectAdapterOptions>[] = [
      { apiKey: '' },
      { apiKey: 'bad\r\nkey' },
      { authToken: '' },
      { authToken: 'bad token' },
      { address: 'not-an-address' },
      { address: OTHER_ADDRESS },
      { privateKeyHex: 'secret-not-hex' },
      { privateKeyHex: undefined },
      { chainId: 137 },
      { origin: 'http://api.predict.fun' },
      { origin: 'https://api.predict.fun/v1' },
      { origin: 'https://api.predict.fun?x=1' },
      { expirationSec: 0 },
      { expirationSec: -1 },
      { taker: 'bad' },
    ];
    for (const bad of cases) {
      expect(() => adapterFor(bad)).toThrow('Invalid Predict.fun credentials or options');
    }
    const loopback = adapterFor({ origin: 'http://127.0.0.1:8080/' });
    expect(loopback.origin).toBe('http://127.0.0.1:8080');
    loopback.close();
  });

  it('rejects mismatched exchange, precision truncation, and invalid order specs before signing', () => {
    const adapter = adapterFor();
    const badSpecs: MarketExecutionSpec[] = [
      { ...baseSpec, exchangeContract: PREDICTFUN_NEG_RISK_CTF_EXCHANGE }, // mismatches negRisk: false
      { ...baseSpec, exchangeContract: OTHER_ADDRESS }, // not in known exchanges
      { ...baseSpec, extra: { isYieldBearing: 'yes' } }, // wrong type
      { ...baseSpec, feeRateBps: 10_001 },
      { ...baseSpec, venue: 'polymarket' },
      { ...baseSpec, tickSize: '0' },
      { ...baseSpec, minOrderSize: '20' },
    ];
    for (const spec of badSpecs) {
      expect(() => adapter.signOrder(baseOrder, spec, SALT)).toThrow(
        'Predict.fun order signing failed',
      );
    }
    const badOrders: DirectOrder[] = [
      { ...baseOrder, price: 0.5555 }, // exceeds 3 sig digits
      { ...baseOrder, price: 0.333, size: 0.01 }, // BUY price*size not divisible by 1e18
      { ...baseOrder, size: 123.456 }, // exceeds 5 sig digits
      { ...baseOrder, size: 0.001 }, // below 0.01 min shares
      { ...baseOrder, price: 0.425 }, // off 0.01 tick
    ];
    for (const order of badOrders) {
      expect(() => adapter.signOrder(order, baseSpec, SALT)).toThrow(
        'Predict.fun order signing failed',
      );
    }
    adapter.close();
  });

  it('auto-discovers ABI-validated native CtfOrderSigner, wipes key copy, and closes once', () => {
    nativeAddon.mockReset();
    let seenKey: Uint8Array | undefined;
    let closeCalls = 0;
    let signCalls = 0;
    class FakeCtfOrderSigner {
      #closed = false;
      #addr: string;
      #key: Buffer;
      constructor(secretKey: Uint8Array) {
        seenKey = secretKey;
        this.#key = Buffer.from(secretKey);
        this.#addr = computeAddress(new SigningKey(this.#key));
      }
      get closed() {
        return this.#closed;
      }
      get address() {
        return this.#addr;
      }
      close() {
        closeCalls += 1;
        this.#closed = true;
        this.#key.fill(0);
      }
      signOrder(domain: PredictfunCtfOrderDomain, order: PredictfunCtfOrderInput) {
        signCalls += 1;
        const digest = TypedDataEncoder.hash(domain, ETHERS_ORDER_TYPES, order);
        const signature = new SigningKey(this.#key).sign(digest).serialized;
        return { digest, signature, signer: this.#addr };
      }
    }
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: FakeCtfOrderSigner,
    } as shared.NativeAddon & { CtfOrderSigner: typeof FakeCtfOrderSigner });

    const adapter = new PredictfunDirectAdapter({
      ...baseOptions,
      nativeSigner: undefined,
    });
    expect(seenKey).toBeInstanceOf(Uint8Array);
    expect(Array.from(seenKey!)).toEqual(new Array(32).fill(0));
    const req = adapter.signOrder(baseOrder, baseSpec, SALT);
    expect(signCalls).toBe(1);
    expect(JSON.parse(req.body).data.order.signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
    adapter.close();
    adapter.close(); // idempotent
    expect(closeCalls).toBe(1);
  });

  it('falls back to ethers when native addon is absent or fails ABI validation', () => {
    const brokenAddons: unknown[] = [
      undefined,
      { ABI_VERSION: 1, RECORD_LEN: 192 }, // missing CtfOrderSigner
      { ABI_VERSION: 1, RECORD_LEN: 192, CtfOrderSigner: {} }, // not a function
      {
        ABI_VERSION: 1,
        RECORD_LEN: 192,
        CtfOrderSigner: class MissingClose {
          signOrder() {
            return {};
          }
        },
      },
      {
        ABI_VERSION: 1,
        RECORD_LEN: 192,
        get CtfOrderSigner() {
          throw Error('boom');
        },
      },
    ];
    for (const addon of brokenAddons) {
      nativeAddon.mockReset();
      nativeAddon.mockReturnValue(addon as shared.NativeAddon | undefined);
      const adapter = new PredictfunDirectAdapter({ ...baseOptions, nativeSigner: undefined });
      const req = adapter.signOrder(baseOrder, baseSpec, SALT);
      expect(JSON.parse(req.body).data.order.signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
      adapter.close();
    }
  });

  it('supports borrowed nativeSigner instance without privateKeyHex and never closes it', () => {
    const { signer, signOrder, close } = makeNativeSigner();
    const adapter = new PredictfunDirectAdapter({
      apiKey: API_KEY,
      authToken: AUTH_TOKEN,
      address: ADDRESS,
      nativeSigner: signer,
    });
    const req = adapter.signOrder(baseOrder, baseSpec, SALT);
    expect(signOrder).toHaveBeenCalledTimes(1);
    expect(JSON.parse(req.body).data.order.maker).toBe(ADDRESS);
    adapter.close();
    expect(close).not.toHaveBeenCalled();
  });

  it('rejects tampered native digest, signer, or signature', () => {
    const bads = [
      { tamperDigest: `0x${'00'.repeat(32)}` },
      { tamperSigner: OTHER_ADDRESS },
      { tamperSignature: `0x${'aa'.repeat(65)}` },
      { forceClosed: true },
    ];
    for (const tamper of bads) {
      const { signer } = makeNativeSigner(PRIVATE_KEY_HEX, tamper);
      if (tamper.forceClosed) {
        expect(() => adapterFor({ nativeSigner: signer })).toThrow(
          'Invalid Predict.fun credentials or options',
        );
        continue;
      }
      const adapter = adapterFor({ nativeSigner: signer });
      expect(() => adapter.signOrder(baseOrder, baseSpec, SALT)).toThrow(
        'Predict.fun order signing failed',
      );
      adapter.close();
    }
  });

  it('enforces close() idempotency, closed guards, and mid-call close guards', () => {
    const adapterHolder: { current?: InstanceType<typeof PredictfunDirectAdapter> } = {};
    const { signer } = makeNativeSigner(PRIVATE_KEY_HEX, {
      onSign: () => adapterHolder.current?.close(),
    });
    const adapter = adapterFor({ nativeSigner: signer });
    adapterHolder.current = adapter;
    expect(() => adapter.signOrder(baseOrder, baseSpec, SALT)).toThrow(
      'Predict.fun adapter closed',
    );
    expect(() => adapter.signCancel('1001')).toThrow('Predict.fun adapter closed');
    expect(() => adapter.parseOrder(ok({ success: true, data: { orderId: '1' } }))).toThrow(
      'Predict.fun adapter closed',
    );
    expect(() => adapter.parseCancel(ok({ success: true, removed: ['1'] }), '1')).toThrow(
      'Predict.fun adapter closed',
    );
    adapter.close(); // idempotent

    const cancelHolder: { current?: InstanceType<typeof PredictfunDirectAdapter> } = {};
    const cancelAdapter = adapterFor({
      nowMs: () => {
        cancelHolder.current?.close();
        return NOW;
      },
    });
    cancelHolder.current = cancelAdapter;
    expect(() => cancelAdapter.signCancel('1001')).toThrow('Predict.fun adapter closed');

    // Throwing owned close() surfaces sanitized error and detaches native handle.
    const { signer: throwingSigner, close: throwClose } = makeNativeSigner(PRIVATE_KEY_HEX, {
      onClose: () => {
        throw Error('native-internal-secret');
      },
    });
    class ThrowingCtor {
      get closed() {
        return throwingSigner.closed;
      }
      get address() {
        return throwingSigner.address;
      }
      close() {
        throwingSigner.close();
      }
      signOrder(d: PredictfunCtfOrderDomain, o: PredictfunCtfOrderInput) {
        return throwingSigner.signOrder(d, o);
      }
    }
    const ownThrowing = adapterFor({ nativeSigner: ThrowingCtor });
    expect(() => ownThrowing.close()).toThrow('Predict.fun signer close failed');
    ownThrowing.close(); // second call is a clean no-op
    expect(throwClose).toHaveBeenCalledTimes(1);
  });

  describe('parseOrder fail-closed reconciliation', () => {
    it('accepts clean open, partial fill, full fill, and clean rejection with echoed identity', () => {
      const adapter = adapterFor();
      const req = adapter.signOrder(baseOrder, baseSpec, SALT);
      const sent = JSON.parse(req.body).data.order;
      const digest = TypedDataEncoder.hash(
        {
          name: 'predict.fun CTF Exchange',
          version: '1',
          chainId: 56,
          verifyingContract: PREDICTFUN_CTF_EXCHANGE,
        },
        ETHERS_ORDER_TYPES,
        {
          salt: sent.salt,
          maker: sent.maker,
          signer: sent.signer,
          taker: sent.taker,
          tokenId: sent.tokenId,
          makerAmount: sent.makerAmount,
          takerAmount: sent.takerAmount,
          expiration: sent.expiration,
          nonce: sent.nonce,
          feeRateBps: sent.feeRateBps,
          side: sent.side,
          signatureType: sent.signatureType,
        },
      );

      // Clean open ack with full echoed identity
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: { orderId: 'v-100', orderHash: digest, status: 'OPEN', order: sent },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: true, venueOrderId: 'v-100' });

      // Multiple individual fills reconciling weighted average and usdGross
      adapter.signOrder(baseOrder, baseSpec, SALT + 1);
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-101',
              status: 'PARTIALLY_FILLED',
              contractsGross: '5',
              filledQuantity: '5',
              amountFilled: '5000000000000000000',
              usdGross: '2.02',
              avgPrice: '0.404',
              fills: [
                { fillId: 'f1', size: '2', price: '0.38' },
                { fillId: 'f2', size: '3', price: '0.42' },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: 'v-101',
        fills: [
          { fillId: 'f1', size: 2, price: 0.38 },
          { fillId: 'f2', size: 3, price: 0.42 },
        ],
      });

      // Clean full fill using aggregate avgPrice
      adapter.signOrder(baseOrder, baseSpec, SALT + 2);
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-102',
              status: 'FILLED',
              filledQuantity: '10',
              avgPrice: '0.41',
              usdGross: '4.1',
              settlementStatus: 'CONFIRMED',
              matched: true,
            },
          }),
          baseOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: 'v-102',
        fills: [{ fillId: 'v-102', size: 10, price: 0.41 }],
      });

      // Clean rejection echoing exact submitted signature and salt
      const rejReq = adapter.signOrder(baseOrder, baseSpec, SALT + 3);
      const rejSent = JSON.parse(rejReq.body).data.order;
      expect(
        adapter.parseOrder(
          ok({
            success: false,
            error: 'insufficient balance',
            data: { status: 'REJECTED', order: rejSent },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: false });

      // Terminal canceled with zero fills releases reservation; with fills returns accepted+fills
      adapter.signOrder(baseOrder, baseSpec, SALT + 4);
      expect(
        adapter.parseOrder(
          ok({ success: true, data: { orderId: 'v-104', status: 'CANCELED', filledQuantity: 0 } }),
          baseOrder,
        ),
      ).toEqual({ accepted: false });

      adapter.signOrder(baseOrder, baseSpec, SALT + 5);
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-105',
              status: 'EXPIRED',
              filledQuantity: '3',
              avgPrice: '0.4',
            },
          }),
          baseOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: 'v-105',
        fills: [{ fillId: 'v-105', size: 3, price: 0.4 }],
      });

      // Clean open ack with duplicate identical data.order and body.order
      const dupReq = adapter.signOrder(baseOrder, baseSpec, SALT + 6);
      const dupSent = JSON.parse(dupReq.body).data.order;
      const dupDigest = TypedDataEncoder.hash(
        {
          name: 'predict.fun CTF Exchange',
          version: '1',
          chainId: 56,
          verifyingContract: PREDICTFUN_CTF_EXCHANGE,
        },
        ETHERS_ORDER_TYPES,
        {
          salt: dupSent.salt,
          maker: dupSent.maker,
          signer: dupSent.signer,
          taker: dupSent.taker,
          tokenId: dupSent.tokenId,
          makerAmount: dupSent.makerAmount,
          takerAmount: dupSent.takerAmount,
          expiration: dupSent.expiration,
          nonce: dupSent.nonce,
          feeRateBps: dupSent.feeRateBps,
          side: dupSent.side,
          signatureType: dupSent.signatureType,
        },
      );
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: { orderId: 'v-106', orderHash: dupDigest, status: 'OPEN', order: dupSent },
            order: dupSent,
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: true, venueOrderId: 'v-106' });

      adapter.close();
    });

    it('codex R1 [P1] #2: fails closed when settlementStatus is FAILED or reverted with positive fills', () => {
      const adapter = adapterFor();
      const failedStates = [
        'FAILED',
        'REVERTED',
        'REJECTED',
        'CANCELED',
        'CANCELLED',
        'EXPIRED',
        'INVALIDATED',
        'NONE',
        'UNSETTLED',
      ];
      for (const settlementStatus of failedStates) {
        for (const extra of [
          { fills: [{ fillId: 'f1', size: '1', price: '0.40' }], filledQuantity: '1' },
          { matched: true, filledQuantity: '1', avgPrice: '0.40' },
          { contractsGross: '1', avgPrice: '0.40' },
          { usdGross: '0.40', filledQuantity: '1' },
          { amountFilled: '1000000000000000000' },
          { transactionsHashes: ['0xdeadbeef'] },
        ]) {
          adapter.signOrder(baseOrder, baseSpec, SALT + 10);
          expect(() =>
            adapter.parseOrder(
              ok({
                success: true,
                data: {
                  orderId: 'v-failed-settle',
                  status: 'MATCHED',
                  settlementStatus,
                  ...extra,
                },
              }),
              baseOrder,
            ),
          ).toThrow('Invalid venue response');
        }
      }

      // Clean rejection with settlementStatus: FAILED and zero fills still releases reservation.
      adapter.signOrder(baseOrder, baseSpec, SALT + 11);
      expect(
        adapter.parseOrder(
          ok({
            success: false,
            error: 'settlement failed',
            data: { status: 'REJECTED', settlementStatus: 'FAILED', filledQuantity: 0 },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: false });
      adapter.close();
    });

    it('codex R1 [P1] #3: enforces exact effective usdGross / contractsGross against limit with zero slack', () => {
      const adapter = adapterFor();
      const tinyBuy: DirectOrder = { ...baseOrder, id: 'pf-tiny-buy', price: 0.5, size: 0.01 };
      const tinySell: DirectOrder = {
        ...baseOrder,
        id: 'pf-tiny-sell',
        side: 'sell',
        price: 0.5,
        size: 0.01,
      };

      // BUY 0.01 @ 0.50: max allowed usdGross is exact 0.005
      for (const payload of [
        {
          orderId: 'v-over-1',
          status: 'FILLED',
          contractsGross: '0.01',
          avgPrice: '0.50',
          usdGross: '0.005001',
        },
        {
          orderId: 'v-over-2',
          status: 'FILLED',
          contractsGross: '0.01',
          avgPrice: '0.50',
          usdGross: '0.005000000000000001',
        },
        {
          orderId: 'v-over-3',
          status: 'FILLED',
          contractsGross: '0.01',
          usdGross: '0.005001',
        },
        {
          orderId: 'v-over-4',
          status: 'FILLED',
          contractsGross: '0.01',
          usdGross: '0.005000000000000001',
        },
        {
          orderId: 'v-over-5',
          status: 'FILLED',
          contractsGross: '0.01',
          usdGross: '0.005001',
          fills: [{ fillId: 'f1', size: '0.01', price: '0.50' }],
        },
      ]) {
        adapter.signOrder(tinyBuy, baseSpec, SALT + 20);
        expect(() => adapter.parseOrder(ok({ success: true, data: payload }), tinyBuy)).toThrow(
          'Invalid venue response',
        );
      }

      // Exact limit BUY succeeds
      adapter.signOrder(tinyBuy, baseSpec, SALT + 21);
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-buy-ok',
              status: 'FILLED',
              contractsGross: '0.01',
              avgPrice: '0.50',
              usdGross: '0.005',
            },
          }),
          tinyBuy,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: 'v-buy-ok',
        fills: [{ fillId: 'v-buy-ok', size: 0.01, price: 0.5 }],
      });

      // SELL 0.01 @ 0.50: min allowed usdGross is exact 0.005
      for (const payload of [
        {
          orderId: 'v-under-1',
          status: 'FILLED',
          contractsGross: '0.01',
          avgPrice: '0.50',
          usdGross: '0.004999',
        },
        {
          orderId: 'v-under-2',
          status: 'FILLED',
          contractsGross: '0.01',
          avgPrice: '0.50',
          usdGross: '0.004999999999999999',
        },
        {
          orderId: 'v-under-3',
          status: 'FILLED',
          contractsGross: '0.01',
          usdGross: '0.004999',
        },
        {
          orderId: 'v-under-4',
          status: 'FILLED',
          contractsGross: '0.01',
          usdGross: '0.004999',
          fills: [{ fillId: 'f1', size: '0.01', price: '0.50' }],
        },
      ]) {
        adapter.signOrder(tinySell, baseSpec, SALT + 22);
        expect(() => adapter.parseOrder(ok({ success: true, data: payload }), tinySell)).toThrow(
          'Invalid venue response',
        );
      }

      // Exact limit SELL succeeds
      adapter.signOrder(tinySell, baseSpec, SALT + 23);
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-sell-ok',
              status: 'FILLED',
              contractsGross: '0.01',
              avgPrice: '0.50',
              usdGross: '0.005',
            },
          }),
          tinySell,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: 'v-sell-ok',
        fills: [{ fillId: 'v-sell-ok', size: 0.01, price: 0.5 }],
      });
      adapter.close();
    });

    it('codex R1 [P1] #4: rejects mismatched duplicate data.order and body.order on submit', () => {
      const adapter = adapterFor();
      const req = adapter.signOrder(baseOrder, baseSpec, SALT + 30);
      const sent = JSON.parse(req.body).data.order;

      for (const bodyOrder of [
        { ...sent, status: 'FILLED', filledQuantity: '10', avgPrice: '0.40' },
        { ...sent, salt: String(SALT + 999) },
        { ...sent, orderId: 'v-other' },
        { ...sent, error: 'conflict' },
        { ...sent, success: false },
      ]) {
        expect(() =>
          adapter.parseOrder(
            ok({
              success: true,
              data: { orderId: 'v-1', status: 'OPEN', order: sent },
              order: bodyOrder,
            }),
            baseOrder,
          ),
        ).toThrow('Invalid venue response');
      }
      adapter.close();
    });

    it('codex R1 [P1] #5: checks all nested success and ok flags across body, data, and order', () => {
      const adapter = adapterFor();
      const req = adapter.signOrder(baseOrder, baseSpec, SALT + 40);
      const sent = JSON.parse(req.body).data.order;

      for (const payload of [
        { success: true, data: { success: false, orderId: '123' } },
        { success: true, data: { ok: false, orderId: '123' } },
        { success: true, ok: false, data: { orderId: '123' } },
        { success: true, data: { success: null, orderId: '123' } },
        { success: true, data: { ok: 'false', orderId: '123' } },
        { success: true, data: { orderId: '123', order: { ...sent, success: false } } },
        { success: true, data: { orderId: '123', order: { ...sent, ok: false } } },
        { success: true, order: { ...sent, success: false }, data: { orderId: '123' } },
        { success: false, data: { success: true } },
        { success: false, data: { ok: true } },
      ]) {
        expect(() => adapter.parseOrder(ok(payload), baseOrder)).toThrow('Invalid venue response');
      }

      // Consistent true across outer and nested flags succeeds.
      expect(
        adapter.parseOrder(
          ok({ success: true, ok: true, data: { success: true, ok: true, orderId: '123' } }),
          baseOrder,
        ),
      ).toEqual({ accepted: true, venueOrderId: '123' });
      adapter.close();
    });

    it('codex R1 [P1] #6: validates all present price and size aliases in fills, matches, and top level', () => {
      const adapter = adapterFor();
      for (const payload of [
        {
          orderId: 'v-alias-1',
          status: 'PARTIALLY_FILLED',
          filledQuantity: '2',
          fills: [{ fillId: 'f1', size: '2', price: '0.40', executionPrice: '0.70' }],
        },
        {
          orderId: 'v-alias-2',
          status: 'PARTIALLY_FILLED',
          filledQuantity: '2',
          fills: [{ fillId: 'f1', size: '2', price: '0.40', fillPrice: '0.70' }],
        },
        {
          orderId: 'v-alias-3',
          status: 'PARTIALLY_FILLED',
          filledQuantity: '2',
          fills: [{ fillId: 'f1', size: '2', price: '0.40', avgPrice: '0.41' }],
        },
        {
          orderId: 'v-alias-4',
          status: 'PARTIALLY_FILLED',
          filledQuantity: '2',
          fills: [{ fillId: 'f1', size: '2', price: '0.40', avgExecutionPrice: '0.41' }],
        },
        {
          orderId: 'v-alias-5',
          status: 'PARTIALLY_FILLED',
          filledQuantity: '2',
          fills: [{ fillId: 'f1', size: '2', quantity: '3', price: '0.40' }],
        },
        {
          orderId: 'v-alias-6',
          status: 'PARTIALLY_FILLED',
          filledQuantity: '2',
          fills: [{ fillId: 'f1', size: '2', price: '0.40' }],
          matches: [{ fillId: 'f1', size: '2', price: '0.40', executionPrice: '0.70' }],
        },
        {
          orderId: 'v-alias-7',
          status: 'FILLED',
          filledQuantity: '10',
          avgPrice: '0.40',
          executionPrice: '0.70',
        },
        {
          orderId: 'v-alias-8',
          status: 'FILLED',
          filledQuantity: '10',
          avgPrice: '0.40',
          fillPrice: '0.70',
        },
        {
          orderId: 'v-alias-9',
          status: 'FILLED',
          filledQuantity: '10',
          executionPrice: '0.70',
        },
      ]) {
        adapter.signOrder(baseOrder, baseSpec, SALT + 50);
        expect(() => adapter.parseOrder(ok({ success: true, data: payload }), baseOrder)).toThrow(
          'Invalid venue response',
        );
      }

      // Agreeing aliases pass.
      adapter.signOrder(baseOrder, baseSpec, SALT + 51);
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-alias-ok',
              status: 'PARTIALLY_FILLED',
              filledQuantity: '2',
              avgPrice: '0.40',
              executionPrice: '0.400',
              fillPrice: '0.4',
              fills: [
                {
                  fillId: 'f1',
                  size: '2',
                  quantity: '2.0',
                  price: '0.40',
                  executionPrice: '0.400',
                  fillPrice: '0.4',
                  avgPrice: '0.40',
                },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: 'v-alias-ok',
        fills: [{ fillId: 'f1', size: 2, price: 0.4 }],
      });
      adapter.close();
    });

    it('codex R1 [P1] #7: fails closed at 1,024 binding cap without evicting and requires known binding in parseOrder', () => {
      const adapter = adapterFor();

      // Untracked / missing binding fails closed before accepting or rejecting.
      expect(() =>
        adapter.parseOrder(ok({ success: true, data: { orderId: 'v-untracked', status: 'OPEN' } })),
      ).toThrow('Invalid venue response');
      expect(() =>
        adapter.parseOrder(
          ok({ success: true, data: { orderId: 'v-untracked', status: 'OPEN' } }),
          { ...baseOrder, id: 'never-signed' },
        ),
      ).toThrow('Invalid venue response');

      // Fill all 1,024 outstanding binding slots.
      let firstSent: Record<string, unknown> = {};
      for (let i = 0; i < 1_024; i += 1) {
        const order: DirectOrder = { ...baseOrder, id: `cap-${i}` };
        const req = adapter.signOrder(order, baseSpec, SALT + i);
        if (i === 0) firstSent = JSON.parse(req.body).data.order;
      }

      // 1,025th distinct unresolved order must fail closed without evicting cap-0.
      expect(() =>
        adapter.signOrder({ ...baseOrder, id: 'cap-1024' }, baseSpec, SALT + 1_024),
      ).toThrow('Predict.fun order signing failed');

      // cap-0 binding is STILL retained and rejects a tampered signature.
      const firstOrder: DirectOrder = { ...baseOrder, id: 'cap-0' };
      expect(() =>
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-cap-0',
              status: 'OPEN',
              order: { ...firstSent, signature: `0x${'ab'.repeat(65)}` },
            },
          }),
          firstOrder,
        ),
      ).toThrow('Invalid venue response');

      // Resolving cap-0 with its exact binding frees one slot.
      expect(
        adapter.parseOrder(
          ok({
            success: true,
            data: { orderId: 'v-cap-0', status: 'OPEN', order: firstSent },
          }),
          firstOrder,
        ),
      ).toEqual({ accepted: true, venueOrderId: 'v-cap-0' });

      // Duplicate parseOrder after resolution fails closed (binding already consumed).
      expect(() =>
        adapter.parseOrder(
          ok({
            success: true,
            data: { orderId: 'v-cap-0', status: 'OPEN', order: firstSent },
          }),
          firstOrder,
        ),
      ).toThrow('Invalid venue response');

      // Now cap-1024 fits cleanly.
      const freed = adapter.signOrder({ ...baseOrder, id: 'cap-1024' }, baseSpec, SALT + 1_024);
      expect(JSON.parse(freed.body).data.order.salt).toBe(String(SALT + 1_024));
      adapter.close();
    });

    it('checklist #1: never treats contractsGross === 0 as no-fill when any positive indicator exists', () => {
      const adapter = adapterFor();
      const ambiguous: Record<string, unknown>[] = [
        { filledQuantity: '1', avgPrice: '0.4' },
        { usdGross: '0.4' },
        { amountFilled: '1' },
        { matched: true },
        { settlementStatus: 'CONFIRMED' },
        { transactionsHashes: ['0xtx1'] },
        { fills: [{ fillId: 'f1', size: '1', price: '0.4' }] },
      ];
      for (const extra of ambiguous) {
        expect(() =>
          adapter.parseOrder(
            ok({
              success: true,
              data: { orderId: 'v-amb', status: 'OPEN', contractsGross: 0, ...extra },
            }),
            baseOrder,
          ),
        ).toThrow('Invalid venue response');
      }
      adapter.close();
    });

    it('checklist #2: rejects ANY individual fill violating limit even when weighted average passes', () => {
      const adapter = adapterFor();
      // BUY limit is 0.42: avg = (9 * 0.35 + 1 * 0.50) / 10 = 0.365 <= 0.42, but fill f2 is 0.50!
      adapter.signOrder(baseOrder, baseSpec, SALT);
      expect(() =>
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-buy-bad',
              status: 'FILLED',
              filledQuantity: '10',
              avgPrice: '0.365',
              fills: [
                { fillId: 'f1', size: '9', price: '0.35' },
                { fillId: 'f2', size: '1', price: '0.50' },
              ],
            },
          }),
          baseOrder,
        ),
      ).toThrow('Invalid venue response');

      // SELL limit is 0.42: avg = (9 * 0.55 + 1 * 0.40) / 10 = 0.535 >= 0.42, but fill f2 is 0.40!
      const sellOrder: DirectOrder = { ...baseOrder, id: 'pf-sell-1', side: 'sell' };
      adapter.signOrder(sellOrder, baseSpec, SALT + 1);
      expect(() =>
        adapter.parseOrder(
          ok({
            success: true,
            data: {
              orderId: 'v-sell-bad',
              status: 'FILLED',
              filledQuantity: '10',
              avgPrice: '0.535',
              fills: [
                { fillId: 'f1', size: '9', price: '0.55' },
                { fillId: 'f2', size: '1', price: '0.40' },
              ],
            },
          }),
          sellOrder,
        ),
      ).toThrow('Invalid venue response');
      adapter.close();
    });

    it('checklist #3: fails closed on rejection with ANY spend, fill, match, or settlement indicator', () => {
      const adapter = adapterFor();
      const badRejections: Record<string, unknown>[] = [
        { usdGross: '0.01' },
        { contractsGross: '1' },
        { filledQuantity: '0.5' },
        { amountFilled: '1' },
        { matched: true },
        { settlementStatus: 'CONFIRMED' },
        { settlementStatus: 'PENDING' },
        { transactionsHashes: ['0xtx'] },
        { avgPrice: '0.4' },
        { orderId: 'v-live' },
        { status: 'OPEN' },
        { canceled: true },
        { fills: [{ fillId: 'f1', size: '1', price: '0.4' }] },
      ];
      for (const extra of badRejections) {
        expect(() => adapter.parseOrder(ok({ success: false, data: extra }), baseOrder)).toThrow(
          'Invalid venue response',
        );
      }
      adapter.close();
    });

    it('checklist #5: verifies exact echoed signature and salt on BOTH accepted and rejected paths', () => {
      const adapter = adapterFor();
      const req = adapter.signOrder(baseOrder, baseSpec, SALT);
      const sent = JSON.parse(req.body).data.order;
      const otherWallet = Wallet.createRandom();
      const wrongSig = `0x${'ab'.repeat(65)}`;
      const wrongSalt = String(SALT + 999);

      // Accepted path with format-valid but mismatched signature or salt
      for (const badOrder of [
        { ...sent, signature: wrongSig },
        { ...sent, salt: wrongSalt },
        { ...sent, maker: otherWallet.address },
        { ...sent, feeRateBps: '999' },
      ]) {
        expect(() =>
          adapter.parseOrder(
            ok({ success: true, data: { orderId: 'v-1', order: badOrder } }),
            baseOrder,
          ),
        ).toThrow('Invalid venue response');
      }

      // Rejected path with format-valid but mismatched signature or salt
      for (const badOrder of [
        { ...sent, signature: wrongSig },
        { ...sent, salt: wrongSalt },
        { ...sent, takerAmount: '1' },
      ]) {
        expect(() =>
          adapter.parseOrder(
            ok({ success: false, error: 'rejected', data: { order: badOrder } }),
            baseOrder,
          ),
        ).toThrow('Invalid venue response');
      }
      adapter.close();
    });

    it('rejects contradictory statuses, unreconciled avg/usd, missing exec price, and bad HTTP', () => {
      const adapter = adapterFor();
      const badReceipts: VenueResponse[] = [
        ok({ success: 'true', data: { orderId: 'v-1' } }),
        ok({ success: true, error: 'oops', data: { orderId: 'v-1' } }),
        ok({ success: true, data: { orderId: 'v-1', status: 'REJECTED' } }),
        ok({ success: true, status: 'OPEN', data: { orderId: 'v-1', status: 'FILLED' } }),
        ok({ success: true, data: { orderId: 'v-1', status: 'FILLED' } }), // missing fill evidence
        ok({ success: true, data: { orderId: 'v-1', status: 'MATCHED' } }), // missing fill evidence
        ok({
          success: true,
          data: { orderId: 'v-1', status: 'FILLED', filledQuantity: '10' }, // missing exec price
        }),
        ok({
          success: true,
          data: { orderId: 'v-1', status: 'FILLED', filledQuantity: '5', avgPrice: '0.4' }, // underfilled
        }),
        ok({
          success: true,
          data: {
            orderId: 'v-1',
            status: 'PARTIALLY_FILLED',
            filledQuantity: '10',
            avgPrice: '0.4',
          }, // fully filled
        }),
        ok({
          success: true,
          data: {
            orderId: 'v-1',
            status: 'PARTIALLY_FILLED',
            filledQuantity: '5',
            avgPrice: '0.45', // mismatches weighted avg 0.40
            fills: [{ fillId: 'f1', size: '5', price: '0.40' }],
          },
        }),
        ok({
          success: true,
          data: {
            orderId: 'v-1',
            status: 'PARTIALLY_FILLED',
            filledQuantity: '5',
            usdGross: '3.00', // mismatches 5 * 0.40 = 2.00
            fills: [{ fillId: 'f1', size: '5', price: '0.40' }],
          },
        }),
        ok({
          success: true,
          data: {
            orderId: 'v-1',
            status: 'PARTIALLY_FILLED',
            filledQuantity: '4',
            fills: [
              { fillId: 'dup', size: '2', price: '0.40' },
              { fillId: 'dup', size: '2', price: '0.40' },
            ],
          },
        }),
        ok({ success: true, data: { orderId: 'v-1', status: 'CANCELED', canceled: false } }),
        ok({ success: true, data: { orderId: 'v-1' } }, 500),
        { status: 200, body: Buffer.from('{bad json') },
      ];
      for (const response of badReceipts) {
        expect(() => adapter.parseOrder(response, baseOrder)).toThrow('Invalid venue response');
      }
      adapter.close();
    });
  });

  describe('signCancel & parseCancel fail-closed checks', () => {
    it('codex R1 [P1] #1: mirrors predictfun.ts on-chain cancel requirement and never reports removed as canceled', () => {
      const adapter = adapterFor();
      expect(() => adapter.signCancel('9001')).toThrow(NotSupportedError);
      expect(() => adapter.signCancel('9001')).toThrow(/CTFExchange\.cancelOrders/);

      // Off-chain removal or unverified HTTP cancel claims never report complete cancellation.
      for (const unconfirmed of [
        { success: true, removed: ['9001'], noop: [] },
        { canceled: true, orderId: '9001', filledQuantity: 0 },
        { success: true, orderId: '9001', status: 'REMOVED' },
        { success: true, orderId: '9001', status: 'CANCELED' },
        { success: true, orderId: '9001', status: 'INVALIDATED' },
      ]) {
        expect(() => adapter.parseCancel(ok(unconfirmed), '9001')).toThrow(
          'Invalid venue response',
        );
      }

      // Definite non-cancel responses still return false.
      expect(adapter.parseCancel(ok({ success: true, removed: [], noop: ['9001'] }), '9001')).toBe(
        false,
      );
      expect(adapter.parseCancel(ok({ success: true, removed: ['9002'], noop: [] }), '9001')).toBe(
        false,
      );
      expect(adapter.parseCancel(ok({ success: false, error: 'not found' }), '9001')).toBe(false);
      expect(adapter.parseCancel(ok({ status: 'OPEN', orderId: '9001' }), '9001')).toBe(false);
      adapter.close();
    });

    it('codex R1 [P1] #4/#5: rejects mismatched duplicate orders and nested success/ok flags on cancel', () => {
      const adapter = adapterFor();
      for (const bad of [
        {
          success: true,
          noop: ['9001'],
          data: { order: { orderId: '9001', status: 'OPEN' } },
          order: { orderId: '9001', status: 'FILLED', filledQuantity: '1', avgPrice: '0.4' },
        },
        {
          success: true,
          noop: ['9001'],
          data: { order: { orderId: '9001', status: 'OPEN' } },
          order: { orderId: '9002', status: 'OPEN' },
        },
        { success: true, data: { success: false }, noop: ['9001'] },
        { success: true, ok: false, noop: ['9001'] },
        { success: false, data: { ok: true }, noop: ['9001'] },
        { success: true, data: { order: { orderId: '9001', ok: false } }, noop: ['9001'] },
      ]) {
        expect(() => adapter.parseCancel(ok(bad), '9001')).toThrow('Invalid venue response');
      }
      adapter.close();
    });

    it('checklist #4: checks execution/settlement consistency on cancel EVEN when canceled: true and status omitted', () => {
      const adapter = adapterFor();
      const contradictory: Record<string, unknown>[] = [
        { usdGross: '1' },
        { filledQuantity: '1' },
        { contractsGross: '1' },
        { amountFilled: '100' },
        { contractsGross: 0, usdGross: '1' },
        { matched: true },
        { settlementStatus: 'CONFIRMED' },
        { settlementStatus: 'PENDING' },
        { transactionsHashes: ['0xtx'] },
        { avgPrice: '0.4' },
        { fills: [{ fillId: 'f1', size: '1', price: '0.4' }] },
        { error: 'already filled' },
      ];
      for (const extra of contradictory) {
        expect(() =>
          adapter.parseCancel(ok({ canceled: true, orderId: '9001', ...extra }), '9001'),
        ).toThrow('Invalid venue response');
      }
      adapter.close();
    });

    it('requires explicit orderId match and rejects contradictory remove/noop/error payloads', () => {
      const adapter = adapterFor();
      const badCancels: [VenueResponse, string | undefined][] = [
        [ok({ canceled: true }), '9001'], // missing orderId
        [ok({ canceled: true, orderId: '9999' }), '9001'], // mismatched orderId
        [ok({ success: true, removed: ['9001'], noop: [] }), undefined], // no expected orderId
        [ok({ success: true, removed: ['9001'], noop: ['9001'] }), '9001'], // both removed and noop
        [ok({ success: true, removed: ['9001'], error: 'boom' }), '9001'], // contradictory error
        [ok({ success: true, removed: ['9001'], status: 'OPEN' }), '9001'],
        [ok({ success: true, removed: [], noop: ['9001'], canceled: true }), '9001'],
        [ok({ success: true }), '9001'], // unrecognized payload
        [ok({ success: true, removed: ['9001'] }, 502), '9001'],
      ];
      for (const [resp, id] of badCancels) {
        expect(() => adapter.parseCancel(resp, id)).toThrow('Invalid venue response');
      }
      adapter.close();
    });
  });

  it('adversarial boundary fuzzing rejects null, sparse arrays, bad types, extreme floats, and blank IDs', () => {
    const adapter = adapterFor();
    const sparse = Array(2);
    sparse[0] = { fillId: 'f1', size: '1', price: '0.4' };
    const sparseIds = Array(2);
    sparseIds[0] = '9001';

    // Bad receipt inputs
    for (const payload of [
      null,
      'string',
      [],
      { success: true, data: { orderId: ' ', status: 'OPEN' } },
      { success: true, data: { orderId: 'v-1', fills: sparse } },
      { success: true, data: { orderId: 'v-1', fills: [null] } },
      { success: true, data: { orderId: 'v-1', contractsGross: '1e308', avgPrice: '0.4' } },
      { success: true, data: { orderId: 'v-1', contractsGross: '1e-19', avgPrice: '0.4' } },
      { success: true, data: { orderId: 'v-1', contractsGross: '-1', avgPrice: '0.4' } },
      { success: true, data: { orderId: 'v-1', matched: 'true' } },
      { success: true, data: { orderId: 'v-1', settlementStatus: 'MYSTERY' } },
    ]) {
      expect(() => adapter.parseOrder(ok(payload), baseOrder)).toThrow('Invalid venue response');
    }

    // Bad cancel inputs
    for (const badId of ['', '   ', '.', '..', 'a b', 'bad\nid', 'x\uD800y']) {
      expect(() => adapter.signCancel(badId)).toThrow('Predict.fun cancel signing failed');
    }
    expect(() => adapter.parseCancel(ok({ success: true, removed: sparseIds }), '9001')).toThrow(
      'Invalid venue response',
    );

    // Extreme floats and blank IDs on signOrder
    for (const badOrder of [
      { ...baseOrder, id: '' },
      { ...baseOrder, id: 'a b' },
      { ...baseOrder, price: Number.NaN },
      { ...baseOrder, price: Number.POSITIVE_INFINITY },
      { ...baseOrder, price: -0.5 },
      { ...baseOrder, price: 1.0001 },
      { ...baseOrder, size: Number.NaN },
      { ...baseOrder, size: 1e308 },
      { ...baseOrder, size: 1e-19 },
    ]) {
      expect(() => adapter.signOrder(badOrder, baseSpec, SALT)).toThrow(
        'Predict.fun order signing failed',
      );
    }
    adapter.close();
  });

  it('integrates end-to-end with DirectSession, DirectEngine, DirectWal, and WarmVenuePool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-direct-'));
    try {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const realNow = Date.now();
      const sessionSpec: MarketExecutionSpec = {
        ...baseSpec,
        issuedAtMs: realNow - 1_000,
        expiresAtMs: realNow + 60_000,
      };
      const specJson = JSON.stringify(sessionSpec, (_, v: unknown) => {
        if (!v || typeof v !== 'object') return v;
        return Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      });
      const sig = sign(
        null,
        Buffer.from('predictefy.direct.market-spec.v1\n' + specJson),
        privateKey,
      ).toString('base64url');

      const leaseClient = new DirectLeaseClient({
        baseUrl: 'https://exec.example.test',
        wallNow: () => realNow,
        monotonicNow: () => 0,
        fetchFn: (async () =>
          Response.json(
            {
              success: true,
              data: {
                leaseId: 'lease-1',
                epoch: 1,
                leaseTag: 7,
                expiresAt: new Date(realNow + 60_000).toISOString(),
                serverNowMs: realNow,
              },
            },
            { status: 200 },
          )) as typeof fetch,
      });
      const engine = new DirectEngine({
        leaseClient,
        accountId: 'acct-1',
        heartbeatIntervalMs: 60_000,
      });
      const leaseParams = {
        venue: 'predictfun',
        exposureSlice: 100,
        filledSlice: 100,
        ttlSec: 60,
        idempotencyKey: 'idem-1',
      };
      await engine.acquire(leaseParams);

      const wal = new DirectWal(join(dir, 'pf.wal'));
      let submittedSalt: unknown;
      const transport: VenueTransport = {
        warmup: jest.fn<VenueTransport['warmup']>(async () => undefined),
        request: jest.fn<VenueTransport['request']>(async (req) => {
          if (req.path === '/v1/orders') {
            const rawBody =
              typeof req.body === 'string'
                ? req.body
                : Buffer.isBuffer(req.body)
                  ? req.body.toString('utf8')
                  : '';
            const { order } = JSON.parse(rawBody).data;
            submittedSalt = order.salt;
            return ok({
              success: true,
              data: { orderId: '777', status: 'OPEN', order },
            });
          }
          return ok({ success: true, removed: ['777'], noop: [] });
        }),
        close: jest.fn(),
      };
      const pool = new WarmVenuePool({ allowedOrigins: [PREDICTFUN_API_URL], transport });
      const adapter = adapterFor();
      const session = new DirectSession({
        engine,
        wal,
        pool,
        adapter,
        marketSpecs: {
          get: () => ({ payload: sessionSpec, kid: 'k1', alg: 'Ed25519', sig }),
          keysByKid: new Map([['k1', publicKey]]),
        },
        dropCopies: { enqueue: () => undefined },
        killSwitch: () => ({
          halts: [],
          breakers: { feedStaleMs: 0, walError: false, leaseQuarantined: false },
        }),
        nowMs: () => realNow,
      });

      const placed = await session.placeOrder(baseOrder);
      expect(placed).toEqual({ accepted: true, venueOrderId: '777' });
      const { lastSalt, nextSeq32 } = wal.leaseState('lease-1');
      expect(lastSalt).toBeGreaterThan(0);
      expect(lastSalt).toBeLessThanOrEqual(2_147_483_647);
      expect(submittedSalt).toBe(String(lastSalt));
      expect(nextSeq32).toBe(engine.getSnapshot().nextSeq32);
      await expect(session.cancelOrder('777')).rejects.toThrow('Cancellation failed');
      session.close();
      adapter.close();

      const resumed = new DirectEngine({
        leaseClient,
        accountId: 'acct-1',
        initialSeq32: nextSeq32,
      });
      try {
        await resumed.acquire(leaseParams);
        expect(resumed.allocateSalt()).toBe(nextSeq32);
      } finally {
        resumed.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
