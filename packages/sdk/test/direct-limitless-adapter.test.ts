import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SigningKey, TypedDataEncoder, Wallet } from 'ethers';
import * as shared from '../src/direct-transport/adapters/shared.js';
import { DirectEngine, DirectLeaseClient } from '../src/direct/index.js';
import type {
  DirectOrder,
  MarketExecutionSpec,
  SignedMarketExecutionSpec,
  VenueDirectAdapter,
  VenueResponse,
  VenueTransport,
} from '../src/direct-transport/index.js';
import type {
  LimitlessCtfOrderDomain,
  LimitlessCtfOrderInput,
  LimitlessCtfOrderSignOutput,
  LimitlessDirectAdapterOptions,
  LimitlessNativeCtfOrderSigner,
} from '../src/venue-accounts/limitless.js';

// Force deterministic fallback/native control even when @predictefy/exec-core-node is installed.
const nativeAddon = jest.fn<typeof shared.nativeAddon>();
jest.unstable_mockModule('../src/direct-transport/adapters/shared.js', () => ({
  ...shared,
  nativeAddon,
}));

const {
  LIMITLESS_BASE_CHAIN_ID,
  LIMITLESS_V3_SIMPLE_EXCHANGE,
  LimitlessDirectAdapter,
  buildLimitlessOrder,
  buildLimitlessRequestHeaders,
  signLimitlessOrder,
} = await import('../src/venue-accounts/limitless.js');
const { DirectSession, DirectWal, WarmVenuePool } =
  await import('../src/direct-transport/index.js');

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OTHER_PRIVATE_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER_ADDRESS = new Wallet(OTHER_PRIVATE_KEY).address;
const OWNER_ID = 4242;
const API_KEY = 'limitless-api-key-test';
const SCOPED_API_KEY = 'lmts-scoped-key-test';
const SCOPED_API_SECRET = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const SLUG = 'doge-up-or-down-daily-1783612800';
const TOKEN_YES = '74342822607920627529671190134784974807193804148539661920621719393105547397621';
const TOKEN_NO = '11223344556677889900112233445566778899001122334455667788990011223344556677889';
const NEG_RISK_EXCHANGE = '0xe3E00BA3a9888d1DE4834269f62ac008b4BB5C47';
const ORDER_ID = 'limitless-order-123';
const SALT = 1_700_000_000_000_000;
const NOW_MS = 1_786_380_000_000;
const TX_HASH = '0x' + 'ab'.repeat(32);

// Pinned vector matching limitless-trading.test.ts: BUY 1.25 @ 0.57, feeRateBps 100, salt SALT.
const PINNED_SIGNATURE =
  '0x8feec9a3c10d849b7d53fdda255106623b9e559d98fa4e3323cd800b7110dc01' +
  '1fcbc9d900dc07f245b899ea7a65fa6525df5bd642666e0c5a0bef7bde1cc0c71c';

const baseOrder: DirectOrder = {
  id: 'client-order-1',
  marketId: SLUG,
  outcomeId: TOKEN_YES,
  side: 'buy',
  price: 0.57,
  size: 1.25,
};

const baseSpec: MarketExecutionSpec = {
  version: 1,
  venue: 'limitless',
  marketId: SLUG,
  outcomeId: TOKEN_YES,
  exchangeContract: LIMITLESS_V3_SIMPLE_EXCHANGE,
  tickSize: '0.01',
  minOrderSize: '1',
  feeRateBps: 100,
  negRisk: false,
  takerDelayMs: 0,
  issuedAtMs: NOW_MS - 1_000,
  expiresAtMs: NOW_MS + 60_000,
  specSeq: 1,
};

const baseOptions: LimitlessDirectAdapterOptions = {
  privateKey: PRIVATE_KEY,
  walletAddress: OWNER,
  ownerId: OWNER_ID,
  apiKey: API_KEY,
  scopedApiKey: SCOPED_API_KEY,
  scopedApiSecret: SCOPED_API_SECRET,
  nowMs: () => NOW_MS,
};

const orderTypes = {
  Order: [
    { name: 'salt', type: 'uint256' },
    { name: 'maker', type: 'address' },
    { name: 'signer', type: 'address' },
    { name: 'taker', type: 'address' },
    { name: 'tokenId', type: 'uint256' },
    { name: 'makerAmount', type: 'uint256' },
    { name: 'takerAmount', type: 'uint256' },
    { name: 'expiration', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'feeRateBps', type: 'uint256' },
    { name: 'side', type: 'uint8' },
    { name: 'signatureType', type: 'uint8' },
  ],
};

function adapterFor(extra: Partial<LimitlessDirectAdapterOptions> = {}) {
  return new LimitlessDirectAdapter({ ...baseOptions, ...extra });
}

function okResponse(body: unknown, status = 200): VenueResponse {
  return { status, body: Buffer.from(JSON.stringify(body), 'utf8') };
}

function makeFakeNativeSigner(
  privateKeyHex: string,
  overrides: Partial<LimitlessNativeCtfOrderSigner> = {},
): {
  signer: LimitlessNativeCtfOrderSigner;
  signCalls: Array<{ domain: LimitlessCtfOrderDomain; order: LimitlessCtfOrderInput }>;
  closeCount: () => number;
} {
  const wallet = new Wallet(privateKeyHex);
  const signingKey = new SigningKey(privateKeyHex);
  const signCalls: Array<{ domain: LimitlessCtfOrderDomain; order: LimitlessCtfOrderInput }> = [];
  let closes = 0;
  let closed = false;
  const signer: LimitlessNativeCtfOrderSigner = {
    get closed() {
      return closed;
    },
    address: wallet.address,
    signOrder(domain, order): LimitlessCtfOrderSignOutput {
      signCalls.push({ domain, order });
      const digest = TypedDataEncoder.hash(domain, orderTypes, order);
      const signature = signingKey.sign(digest).serialized;
      return { digest, signature, signer: wallet.address };
    },
    close() {
      closes += 1;
      closed = true;
    },
    ...overrides,
  };
  return { signer, signCalls, closeCount: () => closes };
}

function signMarketSpec(
  payload: MarketExecutionSpec,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid = 'k1',
): SignedMarketExecutionSpec {
  const json = JSON.stringify(payload, (_, v: unknown) => {
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  const sig = edSign(null, Buffer.from('predictefy.direct.market-spec.v1\n' + json), privateKey);
  return { payload, kid, alg: 'Ed25519', sig: sig.toString('base64url') };
}

beforeEach(() => {
  nativeAddon.mockReset();
  nativeAddon.mockReturnValue(undefined);
});

describe('LimitlessDirectAdapter signing and native/ethers parity', () => {
  it('matches the pinned Limitless EIP-712 vector and buildLimitlessRequestHeaders exactly', async () => {
    const adapter = adapterFor({ signer: false }) satisfies VenueDirectAdapter;
    const req = adapter.signOrder(baseOrder, baseSpec, SALT);
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/orders');
    expect(req.headers['Content-Length']).toBeUndefined();
    expect(req.headers['content-length']).toBeUndefined();
    expect(req.headers['x-api-key']).toBe(API_KEY);
    expect(req.headers).toMatchObject(
      buildLimitlessRequestHeaders({
        credentials: { scopedApiKey: SCOPED_API_KEY, scopedApiSecret: SCOPED_API_SECRET },
        method: 'POST',
        path: '/orders',
        body: req.body,
        clock: () => NOW_MS,
      }),
    );

    const parsedBody = JSON.parse(req.body) as {
      order: Record<string, unknown>;
      orderType: string;
      marketSlug: string;
      ownerId: number;
    };
    const expectedRaw = buildLimitlessOrder({
      owner: OWNER,
      tokenId: TOKEN_YES,
      side: 'buy',
      amount: 1.25,
      price: 0.57,
      feeRateBps: 100,
      salt: SALT,
      expiration: 0,
    });
    const expectedSigned = await signLimitlessOrder(PRIVATE_KEY, expectedRaw);
    expect(expectedSigned.signature).toBe(PINNED_SIGNATURE);
    expect(parsedBody).toEqual({
      order: { ...expectedRaw, price: 0.57, signature: PINNED_SIGNATURE },
      orderType: 'GTC',
      marketSlug: SLUG,
      ownerId: OWNER_ID,
    });

    const cancelReq = adapter.signCancel(ORDER_ID);
    expect(cancelReq.method).toBe('DELETE');
    expect(cancelReq.path).toBe(`/orders/${ORDER_ID}`);
    expect(cancelReq.body).toBe('');
    expect(cancelReq.headers['x-api-key']).toBe(API_KEY);
    expect(cancelReq.headers).toMatchObject(
      buildLimitlessRequestHeaders({
        credentials: { scopedApiKey: SCOPED_API_KEY, scopedApiSecret: SCOPED_API_SECRET },
        method: 'DELETE',
        path: `/orders/${ORDER_ID}`,
        body: '',
        clock: () => NOW_MS,
      }),
    );
    adapter.close();
  });

  it('auto-discovers native CtfOrderSigner, zeroes key input copy, and owns close()', () => {
    const fake = makeFakeNativeSigner(PRIVATE_KEY);
    let capturedKeyBytes: Uint8Array | undefined;
    let capturedSharedBuffer = true;
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: class {
        constructor(secretKey: Uint8Array) {
          capturedKeyBytes = secretKey;
          capturedSharedBuffer = secretKey.buffer instanceof SharedArrayBuffer;
          expect(secretKey).toBeInstanceOf(Uint8Array);
          expect(secretKey.byteLength).toBe(32);
          return fake.signer;
        }
      },
    } as shared.NativeAddon & { CtfOrderSigner: new (secretKey: Uint8Array) => unknown });

    const adapter = adapterFor();
    expect(capturedSharedBuffer).toBe(false);
    // The temporary key copy passed to native constructor is immediately wiped.
    expect(capturedKeyBytes!.every((b) => b === 0)).toBe(true);

    const req = adapter.signOrder(baseOrder, baseSpec, SALT);
    const body = JSON.parse(req.body) as { order: { signature: string } };
    expect(body.order.signature).toBe(PINNED_SIGNATURE);
    expect(fake.signCalls).toHaveLength(1);
    expect(fake.signCalls[0]!.domain).toEqual({
      name: 'Limitless CTF Exchange',
      version: '1',
      chainId: LIMITLESS_BASE_CHAIN_ID,
      verifyingContract: LIMITLESS_V3_SIMPLE_EXCHANGE,
    });
    expect(fake.signCalls[0]!.order).toMatchObject({
      salt: String(SALT),
      maker: OWNER,
      signer: OWNER,
      tokenId: TOKEN_YES,
      makerAmount: '712500',
      takerAmount: '1250000',
      expiration: '0',
      nonce: '0',
      feeRateBps: '100',
      side: 0,
      signatureType: 0,
    });

    // close() is idempotent and closes the owned native signer exactly once.
    adapter.close();
    adapter.close();
    expect(fake.closeCount()).toBe(1);
    expect(() => adapter.signOrder(baseOrder, baseSpec, SALT)).toThrow('Limitless adapter closed');
    expect(() => adapter.signCancel(ORDER_ID)).toThrow('Limitless adapter closed');
  });

  it('uses injected signer without owning or closing it on adapter.close()', () => {
    const fake = makeFakeNativeSigner(PRIVATE_KEY);
    const adapter = adapterFor({ signer: fake.signer, privateKey: undefined });
    const req = adapter.signOrder(baseOrder, baseSpec, SALT);
    const body = JSON.parse(req.body) as { order: { signature: string } };
    expect(body.order.signature).toBe(PINNED_SIGNATURE);
    adapter.close();
    expect(fake.closeCount()).toBe(0);
  });

  it('falls back cleanly to ethers when native addon lacks CtfOrderSigner', () => {
    nativeAddon.mockReturnValue({ ABI_VERSION: 1, RECORD_LEN: 192 });
    const adapter = adapterFor();
    const sellOrder: DirectOrder = { ...baseOrder, side: 'sell' };
    const req = adapter.signOrder(sellOrder, baseSpec, SALT);
    const body = JSON.parse(req.body) as {
      order: { side: number; makerAmount: number; takerAmount: number };
    };
    expect(body.order).toMatchObject({
      side: 1,
      makerAmount: 1_250_000,
      takerAmount: 712_500,
    });
    adapter.close();
  });

  it('fails closed and closes candidate if auto-discovered native signer address mismatches', () => {
    const wrongSigner = makeFakeNativeSigner(OTHER_PRIVATE_KEY);
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: class {
        constructor() {
          return wrongSigner.signer;
        }
      },
    } as shared.NativeAddon & { CtfOrderSigner: new (secretKey: Uint8Array) => unknown });
    expect(() => adapterFor()).toThrow('Invalid Limitless credentials or options');
    expect(wrongSigner.closeCount()).toBe(1);
  });

  it('rejects tampered native signatures (bad digest, high-S, non-27/28 v, wrong signer)', () => {
    const good = makeFakeNativeSigner(PRIVATE_KEY);
    const realSig = good.signer.signOrder(
      {
        name: 'Limitless CTF Exchange',
        version: '1',
        chainId: LIMITLESS_BASE_CHAIN_ID,
        verifyingContract: LIMITLESS_V3_SIMPLE_EXCHANGE,
      },
      {
        salt: String(SALT),
        maker: OWNER,
        signer: OWNER,
        taker: '0x0000000000000000000000000000000000000000',
        tokenId: TOKEN_YES,
        makerAmount: '712500',
        takerAmount: '1250000',
        expiration: '0',
        nonce: '0',
        feeRateBps: '100',
        side: 0,
        signatureType: 0,
      },
    );
    const secpN = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const r = realSig.signature.slice(0, 66);
    const sHigh = (secpN - BigInt('0x' + realSig.signature.slice(66, 130)))
      .toString(16)
      .padStart(64, '0');
    const vOrig = Number.parseInt(realSig.signature.slice(130, 132), 16);
    const vFlip = (vOrig === 27 ? 28 : 27).toString(16);
    const highSSig = `${r}${sHigh}${vFlip}`;
    const vZeroSig = `${realSig.signature.slice(0, 130)}00`;

    for (const bad of [
      { ...realSig, digest: '0x' + '00'.repeat(32) },
      { ...realSig, signer: OTHER_ADDRESS },
      { ...realSig, signature: highSSig },
      { ...realSig, signature: vZeroSig },
      { ...realSig, signature: '0x1234' },
    ]) {
      const adapter = adapterFor({
        signer: makeFakeNativeSigner(PRIVATE_KEY, { signOrder: () => bad }).signer,
      });
      expect(() => adapter.signOrder(baseOrder, baseSpec, SALT)).toThrow(
        'Limitless order signing failed',
      );
      adapter.close();
    }
  });

  it('enforces mid-call close guards during signOrder and signCancel', () => {
    const fake = makeFakeNativeSigner(PRIVATE_KEY);
    const holder: { adapter?: InstanceType<typeof LimitlessDirectAdapter> } = {};
    const closingSigner = makeFakeNativeSigner(PRIVATE_KEY, {
      signOrder(domain, order) {
        holder.adapter?.close();
        return fake.signer.signOrder(domain, order);
      },
    });
    const adapter = adapterFor({ signer: closingSigner.signer });
    holder.adapter = adapter;
    expect(() => adapter.signOrder(baseOrder, baseSpec, SALT)).toThrow('Limitless adapter closed');

    let calls = 0;
    const cancelHolder: { adapter?: InstanceType<typeof LimitlessDirectAdapter> } = {};
    const cancelAdapter = adapterFor({
      signer: false,
      nowMs: () => {
        calls += 1;
        if (calls === 1) cancelHolder.adapter?.close();
        return NOW_MS;
      },
    });
    cancelHolder.adapter = cancelAdapter;
    expect(() => cancelAdapter.signCancel(ORDER_ID)).toThrow('Limitless adapter closed');
  });
});

describe('LimitlessDirectAdapter option and spec validation', () => {
  it('supports apiKey-only and scoped-HMAC-only auth modes, rejecting partial or missing auth', () => {
    const apiOnly = adapterFor({
      scopedApiKey: undefined,
      scopedApiSecret: undefined,
      signer: false,
    });
    const req1 = apiOnly.signOrder(baseOrder, baseSpec, SALT);
    expect(req1.headers['x-api-key']).toBe(API_KEY);
    expect(req1.headers['lmts-signature']).toBeUndefined();
    apiOnly.close();

    const scopedOnly = adapterFor({ apiKey: undefined, signer: false });
    const req2 = scopedOnly.signOrder(baseOrder, baseSpec, SALT);
    expect(req2.headers['x-api-key']).toBeUndefined();
    expect(req2.headers['lmts-api-key']).toBe(SCOPED_API_KEY);
    scopedOnly.close();

    expect(() =>
      adapterFor({ apiKey: undefined, scopedApiKey: undefined, scopedApiSecret: undefined }),
    ).toThrow();
    expect(() => adapterFor({ apiKey: undefined, scopedApiSecret: undefined })).toThrow();
    expect(() => adapterFor({ apiKey: undefined, scopedApiKey: undefined })).toThrow();
    expect(() => adapterFor({ scopedApiSecret: 'not!valid!base64' })).toThrow();
    expect(() => adapterFor({ ownerId: 0 })).toThrow();
    expect(() => adapterFor({ walletAddress: OTHER_ADDRESS })).toThrow();
    expect(() => adapterFor({ origin: 'http://api.limitless.exchange' })).toThrow();
    expect(() => adapterFor({ origin: 'https://api.limitless.exchange/extra' })).toThrow();
    expect(() => adapterFor({ origin: 'https://user:pass@api.limitless.exchange' })).toThrow();
    const loopback = adapterFor({ origin: 'http://127.0.0.1:8080', signer: false });
    expect(loopback.origin).toBe('http://127.0.0.1:8080');
    loopback.close();
  });

  it('rejects neg-risk, wrong exchange, wrong chainId, off-tick price, and invalid salt/expiration', () => {
    const adapter = adapterFor({ signer: false });
    expect(() => adapter.signOrder(baseOrder, { ...baseSpec, negRisk: true }, SALT)).toThrow();
    expect(() =>
      adapter.signOrder(baseOrder, { ...baseSpec, exchangeContract: NEG_RISK_EXCHANGE }, SALT),
    ).toThrow();
    expect(() =>
      adapter.signOrder(baseOrder, { ...baseSpec, extra: { chainId: 137 } }, SALT),
    ).toThrow();
    expect(() =>
      adapter.signOrder(baseOrder, { ...baseSpec, extra: { tokenId: TOKEN_NO } }, SALT),
    ).toThrow();
    expect(() => adapter.signOrder({ ...baseOrder, price: 0.575 }, baseSpec, SALT)).toThrow();
    expect(() => adapter.signOrder({ ...baseOrder, size: 0.5 }, baseSpec, SALT)).toThrow();
    expect(() => adapter.signOrder(baseOrder, baseSpec, 0)).toThrow();
    adapter.close();

    const expiredAdapter = adapterFor({
      signer: false,
      expiration: Math.floor(NOW_MS / 1000) - 1,
    });
    expect(() => expiredAdapter.signOrder(baseOrder, baseSpec, SALT)).toThrow();
    expiredAdapter.close();
  });
});

describe('LimitlessDirectAdapter strict parseOrder receipt parsing', () => {
  it('accepts resting open order and rejects id-less or contradictory receipts', () => {
    const adapter = adapterFor({ signer: false });
    expect(
      adapter.parseOrder(
        okResponse({
          order: {
            id: ORDER_ID,
            status: 'LIVE',
            maker: OWNER,
            signer: OWNER,
            tokenId: TOKEN_YES,
            side: 'BUY',
            price: 0.57,
            makerAmount: 712_500,
            takerAmount: 1_250_000,
          },
          marketSlug: SLUG,
          ownerId: OWNER_ID,
        }),
        baseOrder,
      ),
    ).toEqual({ accepted: true, venueOrderId: ORDER_ID });

    // Missing orderId, missing status, contradictory wrapper statuses, error field, dual wrappers.
    for (const bad of [
      { status: 'LIVE' },
      { id: ORDER_ID },
      { id: ORDER_ID, status: 'LIVE', order: { id: ORDER_ID, status: 'REJECTED' } },
      { id: ORDER_ID, status: 'LIVE', error: 'timeout' },
      { id: ORDER_ID, status: 'LIVE', success: false },
      { id: ORDER_ID, status: 'LIVE', execution: { matched: true, settlementStatus: 'MINED' } },
      {
        order: { id: ORDER_ID, status: 'LIVE' },
        data: { order: { id: ORDER_ID, status: 'LIVE' } },
      },
      { id: ORDER_ID, status: 'FILLED', execution: { settlementStatus: 'FAILED' } },
      {
        id: ORDER_ID,
        status: 'MATCHED',
        execution: { matched: false, settlementStatus: 'MINED' },
      },
      {
        id: ORDER_ID,
        status: 'MATCHED',
        execution: { matched: true, settlementStatus: 'UNMATCHED' },
      },
      { id: ORDER_ID, status: 'MYSTERY_STATE' },
      { id: ORDER_ID, status: 'MATCHED' },
      { id: ORDER_ID, status: 'LIVE', maker: OTHER_ADDRESS },
      { id: ORDER_ID, status: 'LIVE', ownerId: 9999 },
      { id: ORDER_ID, status: 'LIVE', tokenId: TOKEN_NO },
      { id: ORDER_ID, status: 'LIVE', side: 'SELL' },
      { id: ORDER_ID, status: 'LIVE', price: 0.58 },
      { id: ORDER_ID, status: 'LIVE', makerAmount: 712_501 },
    ]) {
      expect(() => adapter.parseOrder(okResponse(bad), baseOrder)).toThrow(
        'Invalid venue response',
      );
    }
    adapter.close();
  });

  it('reconciles totalsRaw and multi-leg weighted-average makerMatches strictly', () => {
    const adapter = adapterFor({ signer: false });
    const order10: DirectOrder = { ...baseOrder, price: 0.5, size: 10 };
    const crossing = {
      order: {
        id: ORDER_ID,
        status: 'MATCHED',
        maker: OWNER,
        signer: OWNER,
        tokenId: TOKEN_YES,
        side: 0,
        makerAmount: 5_000_000,
        takerAmount: 10_000_000,
      },
      makerMatches: [
        { id: 'm-1', orderId: 'maker-a', matchedSize: '4000000', price: '0.40' },
        { id: 'm-2', orderId: 'maker-b', matchedSize: '6000000', price: '0.50' },
      ],
      execution: {
        matched: true,
        settlementStatus: 'MINED',
        txHash: TX_HASH,
        totalsRaw: {
          contractsGross: '10000000',
          contractsNet: '10000000',
          contractsFee: '0',
          usdGross: '4600000',
          usdNet: '4600000',
          usdFee: '0',
        },
      },
    };
    // Weighted avg = (4 * 0.40 + 6 * 0.50) / 10 = 0.46 <= limit 0.50.
    expect(adapter.parseOrder(okResponse(crossing), order10)).toEqual({
      accepted: true,
      venueOrderId: ORDER_ID,
      fills: [{ fillId: TX_HASH, size: 10, price: 0.46 }],
    });

    // Weighted-average makerMatches standalone without totalsRaw.
    expect(
      adapter.parseOrder(
        okResponse({
          order: crossing.order,
          makerMatches: crossing.makerMatches,
          execution: { matched: true, settlementStatus: 'CONFIRMED', tradeEventId: 'evt-1' },
        }),
        order10,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: ORDER_ID,
      fills: [{ fillId: 'evt-1', size: 10, price: 0.46 }],
    });

    // Rejects mismatched totalsRaw fee math, mismatched weighted price, duplicate match ids,
    // mismatched match sum, unpriced matches without totalsRaw, and price worse than limit.
    expect(() =>
      adapter.parseOrder(
        okResponse({
          ...crossing,
          execution: {
            ...crossing.execution,
            totalsRaw: { ...crossing.execution.totalsRaw, contractsFee: '1' },
          },
        }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    expect(() =>
      adapter.parseOrder(
        okResponse({
          ...crossing,
          execution: {
            ...crossing.execution,
            totalsRaw: { ...crossing.execution.totalsRaw, usdGross: '4900000' },
          },
        }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    expect(() =>
      adapter.parseOrder(
        okResponse({
          ...crossing,
          makerMatches: [
            { id: 'm-1', matchedSize: '4000000', price: '0.40' },
            { id: 'm-1', matchedSize: '6000000', price: '0.50' },
          ],
        }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    expect(() =>
      adapter.parseOrder(
        okResponse({
          ...crossing,
          makerMatches: [{ id: 'm-1', matchedSize: '5000000', price: '0.40' }],
        }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    expect(() =>
      adapter.parseOrder(
        okResponse({
          order: crossing.order,
          makerMatches: [{ id: 'm-1', matchedSize: '10000000' }],
          execution: { matched: true, settlementStatus: 'MINED' },
        }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    // Buy execution price 0.55 exceeds limit 0.50.
    expect(() =>
      adapter.parseOrder(
        okResponse({
          order: crossing.order,
          execution: {
            matched: true,
            settlementStatus: 'MINED',
            totalsRaw: { contractsGross: '10000000', usdGross: '5500000' },
          },
        }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    // Partial fill with status='FILLED' contradicts full-fill claim.
    expect(() =>
      adapter.parseOrder(
        okResponse({
          order: { ...crossing.order, status: 'FILLED' },
          execution: {
            matched: true,
            settlementStatus: 'MINED',
            totalsRaw: { contractsGross: '4000000', usdGross: '1600000' },
          },
        }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    // Partial fill with status='MATCHED' is valid for resting GTC orders.
    expect(
      adapter.parseOrder(
        okResponse({
          order: crossing.order,
          execution: {
            matched: true,
            settlementStatus: 'MINED',
            totalsRaw: { contractsGross: '4000000', usdGross: '1600000' },
          },
        }),
        order10,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: ORDER_ID,
      fills: [{ fillId: ORDER_ID, size: 4, price: 0.4 }],
    });
    // Canceled with zero fill releases reservation; with partial fill keeps reservation + records fill.
    expect(
      adapter.parseOrder(
        okResponse({ id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0' }),
        order10,
      ),
    ).toEqual({ accepted: false, venueOrderId: ORDER_ID });
    expect(
      adapter.parseOrder(
        okResponse({
          id: ORDER_ID,
          status: 'CANCELED',
          remainingQuantity: '0',
          filledQuantity: '3',
          avgExecutionPrice: '0.45',
        }),
        order10,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: ORDER_ID,
      fills: [{ fillId: ORDER_ID, size: 3, price: 0.45 }],
    });
    expect(() =>
      adapter.parseOrder(
        okResponse({ id: ORDER_ID, status: 'CANCELED', remainingQuantity: '2' }),
        order10,
      ),
    ).toThrow('Invalid venue response');
    adapter.close();
  });

  it('validates echoed identity before returning on rejected paths and rejects fill/id leaks', () => {
    const adapter = adapterFor({ signer: false });
    expect(
      adapter.parseOrder(
        okResponse({
          status: 'REJECTED',
          marketSlug: SLUG,
          tokenId: TOKEN_YES,
          side: 'BUY',
          maker: OWNER,
          signer: OWNER,
          ownerId: OWNER_ID,
          price: 0.57,
        }),
        baseOrder,
      ),
    ).toEqual({ accepted: false });

    for (const badRejected of [
      { status: 'REJECTED', id: ORDER_ID },
      { status: 'REJECTED', maker: OTHER_ADDRESS },
      { status: 'REJECTED', tokenId: TOKEN_NO },
      { status: 'REJECTED', side: 'SELL' },
      { status: 'REJECTED', marketSlug: 'wrong-market' },
      { status: 'REJECTED', ownerId: 123 },
      { status: 'REJECTED', price: 0.99 },
      { status: 'REJECTED', success: true },
      { status: 'REJECTED', makerMatches: [{ id: 'm-1', matchedSize: '1', price: '0.5' }] },
      {
        status: 'REJECTED',
        execution: { matched: true, settlementStatus: 'FAILED' },
      },
      {
        status: 'REJECTED',
        execution: { totalsRaw: { contractsGross: '100', usdGross: '50' } },
      },
      { status: 'REJECTED', filledQuantity: '0.1', avgExecutionPrice: '0.5' },
    ]) {
      expect(() => adapter.parseOrder(okResponse(badRejected), baseOrder)).toThrow(
        'Invalid venue response',
      );
    }
    adapter.close();
  });
});

describe('LimitlessDirectAdapter strict parseCancel parsing', () => {
  it('requires explicit orderId match and rejects contradictory error or status fields', () => {
    const adapter = adapterFor({ signer: false });
    expect(adapter.parseCancel(okResponse({ id: ORDER_ID, status: 'CANCELLED' }), ORDER_ID)).toBe(
      true,
    );
    expect(
      adapter.parseCancel(
        okResponse({ order: { id: ORDER_ID, status: 'CANCELED', maker: OWNER } }),
        ORDER_ID,
      ),
    ).toBe(true);
    expect(
      adapter.parseCancel(
        okResponse({ data: { order: { orderId: ORDER_ID, status: 'CANCELLED' } } }),
        ORDER_ID,
      ),
    ).toBe(true);
    expect(
      adapter.parseCancel(okResponse({ id: ORDER_ID, status: 'OPEN', error: 'CANNOT_CANCEL' })),
    ).toBe(false);
    expect(adapter.parseCancel(okResponse({ id: ORDER_ID, status: 'FILLED' }), ORDER_ID)).toBe(
      false,
    );
    expect(adapter.parseCancel(okResponse({ id: ORDER_ID, status: 'EXPIRED' }), ORDER_ID)).toBe(
      false,
    );

    for (const bad of [
      { status: 'CANCELLED' },
      { id: 'other-id', status: 'CANCELLED' },
      { id: ORDER_ID, data: { order: { id: 'other-id' } }, status: 'CANCELLED' },
      { id: ORDER_ID, status: 'CANCELLED', error: 'ORDER_NOT_FOUND' },
      { id: ORDER_ID, canceled: true, error: 'ORDER_NOT_FOUND' },
      { id: ORDER_ID, success: true, error: 'ORDER_NOT_FOUND' },
      { id: ORDER_ID, status: 'CANCELLED', success: false },
      { id: ORDER_ID, status: 'OPEN', canceled: true },
      { id: ORDER_ID, canceled: true, cancelled: false },
      { id: ORDER_ID, status: 'CANCELLED', remainingQuantity: '1' },
      { id: ORDER_ID, status: 'CANCELLED', maker: OTHER_ADDRESS },
      { id: ORDER_ID },
    ]) {
      expect(() => adapter.parseCancel(okResponse(bad), ORDER_ID)).toThrow(
        'Invalid venue response',
      );
    }
    expect(() => adapter.parseCancel({ status: 500, body: Buffer.from('{}') })).toThrow(
      'Invalid venue response',
    );
    expect(() => adapter.parseCancel({ status: 200, body: Buffer.from('not-json') })).toThrow(
      'Invalid venue response',
    );
    adapter.close();
  });

  it('fails closed on cancel receipts with settlement or fill evidence even when status is omitted', () => {
    const adapter = adapterFor({ signer: false });
    expect(
      adapter.parseCancel(
        okResponse({
          id: ORDER_ID,
          canceled: true,
          execution: {
            settlementStatus: 'CANCELED',
            matched: false,
            totalsRaw: { contractsGross: '0', usdGross: '0' },
          },
        }),
        ORDER_ID,
      ),
    ).toBe(true);
    expect(
      adapter.parseCancel(
        okResponse({
          id: ORDER_ID,
          canceled: true,
          execution: { settlementStatus: 'UNMATCHED' },
        }),
        ORDER_ID,
      ),
    ).toBe(true);

    for (const bad of [
      { id: ORDER_ID, canceled: true, execution: { settlementStatus: 'CONFIRMED' } },
      { id: ORDER_ID, canceled: true, execution: { settlementStatus: 'MINED' } },
      { id: ORDER_ID, canceled: true, execution: { settlementStatus: 'MATCHED' } },
      { id: ORDER_ID, canceled: true, execution: { settlementStatus: 'PENDING' } },
      { id: ORDER_ID, canceled: true, execution: { matched: true } },
      {
        id: ORDER_ID,
        canceled: true,
        execution: { totalsRaw: { contractsGross: '0', usdGross: '100' } },
      },
      {
        id: ORDER_ID,
        canceled: true,
        execution: { totalsRaw: { contractsGross: '100', usdGross: '50' } },
      },
      { id: ORDER_ID, canceled: true, execution: { txHash: TX_HASH } },
      { id: ORDER_ID, canceled: true, execution: { tradeEventId: 'evt-1' } },
      {
        id: ORDER_ID,
        canceled: true,
        makerMatches: [{ id: 'm-1', matchedSize: '100', price: '0.5' }],
      },
      { id: ORDER_ID, canceled: true, filledQuantity: '1' },
      { id: ORDER_ID, canceled: true, order: { id: ORDER_ID, matchedQuantity: '0.5' } },
      {
        id: ORDER_ID,
        status: 'CANCELED',
        execution: { matched: true, settlementStatus: 'CONFIRMED' },
      },
      {
        id: ORDER_ID,
        status: 'CANCELED',
        execution: { totalsRaw: { contractsGross: '100', usdGross: '50' } },
      },
      { id: ORDER_ID, status: 'CANCELED', execution: { settlementStatus: 'MATCHED' } },
    ]) {
      expect(() => adapter.parseCancel(okResponse(bad), ORDER_ID)).toThrow(
        'Invalid venue response',
      );
    }
    adapter.close();
  });
});

describe('LimitlessDirectAdapter Codex R1 P1 regressions', () => {
  it('P1-1: fails closed when totalsRaw.contractsGross is 0 but any fill/matched field is positive', () => {
    const adapter = adapterFor({ signer: false });
    const order10: DirectOrder = { ...baseOrder, price: 0.5, size: 10 };

    // Explicit zero across both totalsRaw and filledQuantity still releases spend.
    expect(
      adapter.parseOrder(
        okResponse({
          id: ORDER_ID,
          status: 'CANCELED',
          remainingQuantity: '0',
          filledQuantity: '0',
          execution: { totalsRaw: { contractsGross: '0', usdGross: '0' } },
        }),
        order10,
      ),
    ).toEqual({ accepted: false, venueOrderId: ORDER_ID });

    for (const bad of [
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0', filledQuantity: '2' },
        execution: { totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0' },
        filledQuantity: '2',
        execution: { totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0', filledSize: '1' },
        execution: { totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0', filled: '0.5' },
        execution: { totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0' },
        matchedQuantity: '1',
        execution: { totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0' },
        execution: { matchedSize: '100', totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0' },
        execution: { txHash: TX_HASH, totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0' },
        execution: { tradeEventId: 'evt-1', totalsRaw: { contractsGross: '0', usdGross: '0' } },
      },
      {
        order: { id: ORDER_ID, status: 'CANCELED', remainingQuantity: '0', filledQuantity: '0' },
        filledQuantity: '1',
      },
    ]) {
      expect(() => adapter.parseOrder(okResponse(bad), order10)).toThrow('Invalid venue response');
    }
    adapter.close();
  });

  it('P1-2: validates every individual priced makerMatch against the submitted limit price', () => {
    const adapter = adapterFor({ signer: false });
    const buy10: DirectOrder = { ...baseOrder, side: 'buy', price: 0.5, size: 10 };
    const sell10: DirectOrder = { ...baseOrder, side: 'sell', price: 0.5, size: 10 };
    const splitMatches = [
      { id: 'm-1', matchedSize: '5000000', price: '0.30' },
      { id: 'm-2', matchedSize: '5000000', price: '0.70' },
    ];

    // BUY avg is 0.50, but leg m-2 is 0.70 > 0.50 (must reject with and without totalsRaw).
    for (const badBuy of [
      {
        order: { id: ORDER_ID, status: 'MATCHED' },
        makerMatches: splitMatches,
        execution: {
          matched: true,
          settlementStatus: 'MINED',
          totalsRaw: { contractsGross: '10000000', usdGross: '5000000' },
        },
      },
      {
        order: { id: ORDER_ID, status: 'MATCHED' },
        makerMatches: splitMatches,
        execution: { matched: true, settlementStatus: 'CONFIRMED' },
      },
      {
        order: { id: ORDER_ID, status: 'MATCHED' },
        makerMatches: [
          { id: 'm-1', matchedSize: '5000000' },
          { id: 'm-2', matchedSize: '5000000', price: '0.70' },
        ],
        execution: {
          matched: true,
          settlementStatus: 'MINED',
          totalsRaw: { contractsGross: '10000000', usdGross: '5000000' },
        },
      },
    ]) {
      expect(() => adapter.parseOrder(okResponse(badBuy), buy10)).toThrow('Invalid venue response');
    }

    // SELL avg is 0.50, but leg m-1 is 0.30 < 0.50 (must reject with and without totalsRaw).
    for (const badSell of [
      {
        order: { id: ORDER_ID, status: 'MATCHED' },
        makerMatches: splitMatches,
        execution: {
          matched: true,
          settlementStatus: 'MINED',
          totalsRaw: { contractsGross: '10000000', usdGross: '5000000' },
        },
      },
      {
        order: { id: ORDER_ID, status: 'MATCHED' },
        makerMatches: splitMatches,
        execution: { matched: true, settlementStatus: 'CONFIRMED' },
      },
    ]) {
      expect(() => adapter.parseOrder(okResponse(badSell), sell10)).toThrow(
        'Invalid venue response',
      );
    }

    // Valid multi-leg fills where every individual leg satisfies the limit still succeed.
    expect(
      adapter.parseOrder(
        okResponse({
          order: { id: ORDER_ID, status: 'MATCHED' },
          makerMatches: [
            { id: 'm-1', matchedSize: '5000000', price: '0.40' },
            { id: 'm-2', matchedSize: '5000000', price: '0.50' },
          ],
          execution: { matched: true, settlementStatus: 'CONFIRMED' },
        }),
        buy10,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: ORDER_ID,
      fills: [{ fillId: ORDER_ID, size: 10, price: 0.45 }],
    });
    expect(
      adapter.parseOrder(
        okResponse({
          order: { id: ORDER_ID, status: 'MATCHED' },
          makerMatches: [
            { id: 'm-1', matchedSize: '5000000', price: '0.50' },
            { id: 'm-2', matchedSize: '5000000', price: '0.60' },
          ],
          execution: { matched: true, settlementStatus: 'CONFIRMED' },
        }),
        sell10,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: ORDER_ID,
      fills: [{ fillId: ORDER_ID, size: 10, price: 0.55 }],
    });
    adapter.close();
  });

  it('P1-3: fails closed on rejected receipts with positive USD spend or any reported fill', () => {
    const adapter = adapterFor({ signer: false });
    expect(
      adapter.parseOrder(
        okResponse({
          status: 'REJECTED',
          filledQuantity: '0',
          execution: { totalsRaw: { contractsGross: '0', usdGross: '0' } },
        }),
        baseOrder,
      ),
    ).toEqual({ accepted: false });

    for (const bad of [
      {
        status: 'REJECTED',
        execution: { totalsRaw: { contractsGross: '0', usdGross: '100' } },
      },
      {
        status: 'REJECTED',
        execution: { totalsRaw: { contractsGross: '0', usdNet: '100' } },
      },
      {
        status: 'REJECTED',
        execution: { totalsRaw: { contractsGross: '0', usdFee: '1' } },
      },
      {
        status: 'REJECTED',
        execution: { totalsRaw: { contractsGross: '0', contractsFee: '1' } },
      },
      {
        status: 'REJECTED',
        execution: { totalsRaw: { contractsGross: '0', contractsNet: '1' } },
      },
      {
        status: 'REJECTED',
        execution: { tradeEventId: 'evt-1' },
      },
      {
        status: 'REJECTED',
        execution: { matchedSize: '1' },
      },
      {
        status: 'REJECTED',
        order: { status: 'REJECTED' },
        filledQuantity: '0.1',
      },
    ]) {
      expect(() => adapter.parseOrder(okResponse(bad), baseOrder)).toThrow(
        'Invalid venue response',
      );
    }
    adapter.close();
  });

  it('P1-4: fails closed on canceled/expired receipts claiming matched or settled without fill qty', () => {
    const adapter = adapterFor({ signer: false });
    for (const bad of [
      { id: ORDER_ID, status: 'CANCELED', execution: { matched: true } },
      {
        id: ORDER_ID,
        status: 'CANCELED',
        execution: { matched: true, settlementStatus: 'CONFIRMED' },
      },
      {
        id: ORDER_ID,
        status: 'CANCELED',
        execution: { settlementStatus: 'CONFIRMED' },
      },
      {
        id: ORDER_ID,
        status: 'CANCELED',
        execution: { matched: true, settlementStatus: 'MINED' },
      },
      {
        id: ORDER_ID,
        status: 'CANCELED',
        execution: { matched: true, settlementStatus: 'MATCHED' },
      },
      {
        id: ORDER_ID,
        status: 'EXPIRED',
        execution: {
          matched: true,
          settlementStatus: 'CONFIRMED',
          totalsRaw: { contractsGross: '0', usdGross: '0' },
        },
      },
    ]) {
      expect(() => adapter.parseOrder(okResponse(bad), baseOrder)).toThrow(
        'Invalid venue response',
      );
    }
    adapter.close();
  });

  it('P1-6: verifies echoed signature and salt match the submitted signed order', () => {
    const adapter = adapterFor({ signer: false });
    const req1 = adapter.signOrder(baseOrder, baseSpec, SALT);
    const sig1 = (JSON.parse(req1.body) as { order: { signature: string } }).order.signature;
    const req2 = adapter.signOrder({ ...baseOrder, id: 'client-order-2' }, baseSpec, SALT + 1);
    const sig2 = (JSON.parse(req2.body) as { order: { signature: string } }).order.signature;
    expect(sig2.toLowerCase()).not.toBe(sig1.toLowerCase());

    // Exact case-insensitive signature and string/number salt match succeed.
    expect(
      adapter.parseOrder(
        okResponse({
          order: {
            id: ORDER_ID,
            status: 'LIVE',
            signature: '0x' + sig1.slice(2).toUpperCase(),
            salt: String(SALT),
          },
        }),
        baseOrder,
      ),
    ).toEqual({ accepted: true, venueOrderId: ORDER_ID });
    expect(
      adapter.parseOrder(
        okResponse({
          order: {
            id: ORDER_ID,
            status: 'LIVE',
            signature: sig1.toLowerCase(),
            salt: SALT,
          },
        }),
        baseOrder,
      ),
    ).toEqual({ accepted: true, venueOrderId: ORDER_ID });

    // Mismatched signature, mismatched salt, malformed salt, or unsigned orderId fail closed.
    for (const bad of [
      { order: { id: ORDER_ID, status: 'LIVE', signature: sig2 } },
      { order: { id: ORDER_ID, status: 'LIVE', salt: String(SALT + 1) } },
      { order: { id: ORDER_ID, status: 'LIVE', salt: SALT + 1 } },
      { order: { id: ORDER_ID, status: 'LIVE', salt: '0' } },
      { order: { id: ORDER_ID, status: 'LIVE', salt: '0123' } },
      {
        signature: sig1,
        order: { id: ORDER_ID, status: 'LIVE', signature: sig2 },
      },
      {
        salt: String(SALT),
        order: { id: ORDER_ID, status: 'LIVE', salt: String(SALT + 1) },
      },
      { status: 'REJECTED', signature: sig2 },
      { status: 'REJECTED', salt: String(SALT + 1) },
    ]) {
      expect(() => adapter.parseOrder(okResponse(bad), baseOrder)).toThrow(
        'Invalid venue response',
      );
    }

    // Echoed signature or salt without a tracked signOrder binding fails closed.
    expect(() =>
      adapter.parseOrder(okResponse({ order: { id: ORDER_ID, status: 'LIVE', signature: sig1 } }), {
        ...baseOrder,
        id: 'never-signed-order',
      }),
    ).toThrow('Invalid venue response');
    expect(() =>
      adapter.parseOrder(
        okResponse({ order: { id: ORDER_ID, status: 'LIVE', salt: String(SALT) } }),
      ),
    ).toThrow('Invalid venue response');
    adapter.close();
  });

  it('preserves genuine price improvement when no match states a price', () => {
    const adapter = adapterFor({ signer: false });
    const buyOrder: DirectOrder = { ...baseOrder, id: 'buy-improve', price: 0.55, size: 10 };
    adapter.signOrder(buyOrder, baseSpec, SALT);

    // 10 atoms bought for 5 atoms (0.50) vs 0.55 buy limit: floor(10 * 0.55) === 5,
    // which must NOT be overwritten with the 0.55 order limit.
    const buyImprovedNoMatches = adapter.parseOrder(
      okResponse({
        order: { id: ORDER_ID, status: 'MATCHED', side: 0 },
        makerMatches: [],
        execution: {
          matched: true,
          settlementStatus: 'MATCHED',
          totalsRaw: { contractsGross: '10', usdGross: '5' },
        },
      }),
      buyOrder,
    );
    expect(buyImprovedNoMatches.fills).toEqual([
      expect.objectContaining({ size: 0.00001, price: 0.5 }),
    ]);

    // Two unpriced matches for 5 atoms each at 4 total cash (0.40) vs 0.55 buy limit:
    // floor(2.75) + floor(2.75) === 4, must preserve 0.40 instead of clamping to 0.55.
    const buyImprovedTwoUnpriced = adapter.parseOrder(
      okResponse({
        order: { id: ORDER_ID, status: 'MATCHED', side: 0 },
        makerMatches: [
          { id: 'm-1', matchedSize: '5' },
          { id: 'm-2', matchedSize: '5' },
        ],
        execution: {
          matched: true,
          settlementStatus: 'MATCHED',
          totalsRaw: { contractsGross: '10', usdGross: '4' },
        },
      }),
      buyOrder,
    );
    expect(buyImprovedTwoUnpriced.fills).toEqual([
      expect.objectContaining({ size: 0.00001, price: 0.4 }),
    ]);

    // Cash rounded UP past the buy limit (10 * 0.55 = 5.5 -> 6) still clamps to 0.55.
    const buyRoundedUp = adapter.parseOrder(
      okResponse({
        order: { id: ORDER_ID, status: 'MATCHED', side: 0 },
        makerMatches: [{ id: 'm-1', matchedSize: '10' }],
        execution: {
          matched: true,
          settlementStatus: 'MATCHED',
          totalsRaw: { contractsGross: '10', usdGross: '6' },
        },
      }),
      buyOrder,
    );
    expect(buyRoundedUp.fills).toEqual([expect.objectContaining({ size: 0.00001, price: 0.55 })]);

    // Sell at 0.25 limit, 10 atoms sold for 3 cash (0.30): ceil(10 * 0.25) === 3,
    // which must preserve the 0.30 price improvement instead of clamping down to 0.25.
    const sellOrder: DirectOrder = {
      ...baseOrder,
      id: 'sell-improve',
      side: 'sell',
      price: 0.25,
      size: 10,
    };
    adapter.signOrder(sellOrder, baseSpec, SALT + 1);
    const sellImproved = adapter.parseOrder(
      okResponse({
        order: { id: ORDER_ID, status: 'MATCHED', side: 1 },
        makerMatches: [],
        execution: {
          matched: true,
          settlementStatus: 'MATCHED',
          totalsRaw: { contractsGross: '10', usdGross: '3' },
        },
      }),
      sellOrder,
    );
    expect(sellImproved.fills).toEqual([expect.objectContaining({ size: 0.00001, price: 0.3 })]);

    // Cash rounded DOWN below the sell limit (10 * 0.25 = 2.5 -> 2) still clamps to 0.25.
    const sellRoundedDown = adapter.parseOrder(
      okResponse({
        order: { id: ORDER_ID, status: 'MATCHED', side: 1 },
        makerMatches: [{ id: 'm-1', matchedSize: '10' }],
        execution: {
          matched: true,
          settlementStatus: 'MATCHED',
          totalsRaw: { contractsGross: '10', usdGross: '2' },
        },
      }),
      sellOrder,
    );
    expect(sellRoundedDown.fills).toEqual([
      expect.objectContaining({ size: 0.00001, price: 0.25 }),
    ]);
    adapter.close();
  });
});

describe('LimitlessDirectAdapter adversarial boundary inputs', () => {
  it('fails closed on null, sparse arrays, bad types, extreme floats, and blank IDs', () => {
    const adapter = adapterFor({ signer: false });
    const sparseMatches: unknown[] = [];
    sparseMatches[1] = { id: 'm-2', matchedSize: '100', price: '0.5' };

    for (const bad of [null, [], 'str', 123, { status: 'MATCHED', makerMatches: sparseMatches }]) {
      expect(() =>
        adapter.parseOrder({ status: 200, body: Buffer.from(JSON.stringify(bad)) }, baseOrder),
      ).toThrow('Invalid venue response');
    }
    expect(() => adapter.parseOrder({ status: 200, body: Buffer.alloc(0) }, baseOrder)).toThrow(
      'Invalid venue response',
    );

    for (const badNum of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1e308,
      1e-300,
    ]) {
      expect(() => adapter.signOrder({ ...baseOrder, size: badNum }, baseSpec, SALT)).toThrow();
      expect(() => adapter.signOrder({ ...baseOrder, price: badNum }, baseSpec, SALT)).toThrow();
    }
    for (const badPrice of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1e308,
      1e-300,
      'NaN',
      'Infinity',
      '-1',
      '1e308',
      '1e-300',
    ]) {
      expect(() =>
        adapter.parseOrder(
          okResponse({ id: ORDER_ID, status: 'LIVE', price: badPrice }),
          baseOrder,
        ),
      ).toThrow('Invalid venue response');
    }

    for (const badId of ['', '   ', ' ord ', 'ord\n1', '..', '.']) {
      expect(() => adapter.signCancel(badId)).toThrow();
      expect(() =>
        adapter.parseCancel(okResponse({ id: badId, status: 'CANCELLED' }), badId),
      ).toThrow('Invalid venue response');
    }
    adapter.close();
  });
});

describe('LimitlessDirectAdapter DirectSession end-to-end flow', () => {
  it('places, records fill, and cancels through DirectSession with WAL and WarmVenuePool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'limitless-direct-'));
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const signedSpec = signMarketSpec(baseSpec, privateKey);
    const leaseClient = new DirectLeaseClient({
      baseUrl: 'https://exec.example',
      wallNow: () => NOW_MS,
      monotonicNow: () => 0,
      fetchFn: async () =>
        Response.json(
          {
            success: true,
            data: {
              leaseId: 'lease-1',
              leaseTag: 1,
              epoch: 1,
              expiresAt: new Date(NOW_MS + 60_000).toISOString(),
              serverNowMs: NOW_MS,
            },
          },
          { status: 201 },
        ),
    });
    const engine = new DirectEngine({ leaseClient, accountId: OWNER });
    await engine.acquire({
      venue: 'limitless',
      ttlSec: 60,
      exposureSlice: 100,
      filledSlice: 100,
      idempotencyKey: 'lease-1',
    });
    const wal = new DirectWal(join(dir, 'orders'));
    const requests: Array<{ method: string; path: string; body: string }> = [];
    const transport: VenueTransport = {
      async request(req) {
        const body =
          typeof req.body === 'string' ? req.body : req.body ? req.body.toString('utf8') : '';
        requests.push({ method: req.method, path: req.path, body });
        if (req.method === 'POST') {
          return okResponse({
            order: {
              id: ORDER_ID,
              status: 'MATCHED',
              maker: OWNER,
              signer: OWNER,
              tokenId: TOKEN_YES,
              side: 0,
              makerAmount: 712_500,
              takerAmount: 1_250_000,
            },
            execution: {
              matched: true,
              settlementStatus: 'MINED',
              txHash: TX_HASH,
              totalsRaw: { contractsGross: '1250000', usdGross: '712500' },
            },
          });
        }
        return okResponse({ order: { id: ORDER_ID, status: 'CANCELLED' } });
      },
      async warmup() {},
      close() {},
    };
    const pool = new WarmVenuePool({
      transport,
      allowedOrigins: ['https://api.limitless.exchange'],
    });
    const adapter = adapterFor({ signer: false });
    const session = new DirectSession({
      engine,
      wal,
      pool,
      adapter,
      marketSpecs: {
        get: (v, m, o) =>
          v === 'limitless' && m === SLUG && o === TOKEN_YES ? signedSpec : undefined,
        keysByKid: new Map([['k1', publicKey]]),
      },
      dropCopies: { enqueue: () => undefined },
      killSwitch: () => ({
        halts: [],
        breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
      }),
      nowMs: () => NOW_MS,
    });
    try {
      const placed = await session.placeOrder(baseOrder);
      expect(placed).toEqual({
        accepted: true,
        venueOrderId: ORDER_ID,
        fills: [{ fillId: TX_HASH, size: 1.25, price: 0.57 }],
      });
      await expect(session.cancelOrder(ORDER_ID)).resolves.toBe(true);
      expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        'POST /orders',
        `DELETE /orders/${ORDER_ID}`,
      ]);
    } finally {
      session.close();
      adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
