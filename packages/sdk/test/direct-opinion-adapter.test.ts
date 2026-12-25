import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  SigningKey,
  TypedDataEncoder,
  Wallet,
  computeAddress,
  getAddress,
  verifyTypedData,
} from 'ethers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as shared from '../src/direct-transport/adapters/shared.js';
import { DirectEngine, DirectLeaseClient } from '../src/direct/index.js';
import type {
  DirectOrder,
  MarketExecutionSpec,
  VenueTransport,
} from '../src/direct-transport/index.js';
import type {
  OpinionCtfNativeSigner,
  OpinionDirectAdapterOptions,
} from '../src/venue-accounts/opinion.js';

// Control native addon discovery deterministically across hosts with or without the binary.
const nativeAddon = jest.fn<typeof shared.nativeAddon>();
jest.unstable_mockModule('../src/direct-transport/adapters/shared.js', () => ({
  ...shared,
  nativeAddon,
}));

const {
  OPINION_CHAIN_ID,
  OPINION_CTF_EXCHANGE,
  OPINION_DOMAIN_NAME,
  OPINION_DOMAIN_VERSION,
  OPINION_OPENAPI_URL,
  OPINION_ORDER_TYPES,
  OPINION_USDT_BSC,
  OpinionDirectAdapter,
} = await import('../src/venue-accounts/opinion.js');
const { DirectSession, DirectWal, WarmVenuePool } =
  await import('../src/direct-transport/index.js');

const PRIVATE_KEY_HEX = `0x${'42'.repeat(32)}`;
const OTHER_PRIVATE_KEY_HEX = `0x${'43'.repeat(32)}`;
const SIGNER_KEY = new SigningKey(PRIVATE_KEY_HEX);
const SIGNER_ADDRESS = getAddress(computeAddress(SIGNER_KEY));
const OTHER_ADDRESS = getAddress(computeAddress(new SigningKey(OTHER_PRIVATE_KEY_HEX)));
const SAFE_ADDRESS = getAddress('0x00000000000000000000000000000000000000aa');
const API_KEY = 'opinion-direct-secret-api-key';
const MARKET_ID = '42';
const TOKEN_ID = '987654321012345678901234567890';
const NOW_MS = 1_786_380_000_000;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const OPINION_ORIGIN = new URL(OPINION_OPENAPI_URL).origin;
const ETHERS_TYPES = {
  Order: [...OPINION_ORDER_TYPES.Order],
};

const BASE_ORDER: DirectOrder = {
  id: 'client-order-1',
  marketId: MARKET_ID,
  outcomeId: TOKEN_ID,
  side: 'buy',
  price: 0.42,
  size: 10,
};

const BASE_SPEC: MarketExecutionSpec = {
  version: 1,
  venue: 'opinion',
  marketId: MARKET_ID,
  outcomeId: TOKEN_ID,
  exchangeContract: OPINION_CTF_EXCHANGE,
  tickSize: '0.01',
  minOrderSize: '1',
  feeRateBps: 200,
  negRisk: false,
  takerDelayMs: 0,
  issuedAtMs: NOW_MS,
  expiresAtMs: NOW_MS + 60_000,
  specSeq: 1,
};

function makeResponse(body: unknown, status = 200) {
  return { status, body: Buffer.from(JSON.stringify(body)) };
}

function makeOrderReceipt(
  overrides: Record<string, unknown> = {},
  envelopeOverrides: Record<string, unknown> = {},
) {
  return makeResponse({
    errno: 0,
    errmsg: '',
    result: {
      orderData: {
        orderId: 'opinion-ord-1',
        status: 1,
        statusEnum: 'Pending',
        marketId: 42,
        side: 1,
        sideEnum: 'Buy',
        tradingMethod: 2,
        tradingMethodEnum: 'Limit',
        outcomeSide: 1,
        outcomeSideEnum: 'Yes',
        price: '0.42',
        orderShares: '10',
        filledShares: '0',
        filledAmount: '0',
        ...overrides,
      },
    },
    ...envelopeOverrides,
  });
}

function makeAdapter(overrides: Partial<OpinionDirectAdapterOptions> = {}) {
  return new OpinionDirectAdapter({
    apiKey: API_KEY,
    privateKeyHex: PRIVATE_KEY_HEX,
    nowMs: () => NOW_MS,
    ...overrides,
  });
}

function makeMockNativeSigner(
  keyHex = PRIVATE_KEY_HEX,
  overrides: Partial<OpinionCtfNativeSigner> = {},
) {
  const signingKey = new SigningKey(keyHex);
  const address = getAddress(computeAddress(signingKey));
  let closed = false;
  const calls: Array<{ domain: unknown; order: unknown }> = [];
  const signer: OpinionCtfNativeSigner = {
    get closed() {
      return closed;
    },
    get address() {
      return address;
    },
    signOrder(domain, order) {
      if (closed) throw Error('SIGNER_CLOSED');
      calls.push({ domain, order });
      const msg = { ...order };
      const digest = TypedDataEncoder.hash(domain, ETHERS_TYPES, msg);
      const signature = signingKey.sign(digest).serialized;
      return { digest, signature, signer: address };
    },
    close() {
      closed = true;
    },
    ...overrides,
  };
  return {
    signer,
    calls,
    isClosed: () => closed,
    setClosed: (v: boolean) => {
      closed = v;
    },
  };
}

function highSTwinSignature(sigHex: string): string {
  const r = sigHex.slice(0, 66);
  const s = BigInt(`0x${sigHex.slice(66, 130)}`);
  const v = Number.parseInt(sigHex.slice(130, 132), 16);
  const highS = (SECP256K1_N - s).toString(16).padStart(64, '0');
  const flippedV = v === 27 ? '1c' : '1b';
  return `${r}${highS}${flippedV}`;
}

beforeEach(() => {
  nativeAddon.mockReset();
  nativeAddon.mockReturnValue(undefined);
});

describe('OpinionDirectAdapter constants and construction', () => {
  it('reuses canonical exported Opinion domain and contract constants', () => {
    expect(OPINION_CHAIN_ID).toBe(56);
    expect(OPINION_DOMAIN_NAME).toBe('OPINION CTF Exchange');
    expect(OPINION_DOMAIN_VERSION).toBe('1');
    expect(OPINION_CTF_EXCHANGE).toBe(getAddress('0x5f45344126d6488025b0b84a3a8189f2487a7246'));
    expect(OPINION_USDT_BSC).toBe(getAddress('0x55d398326f99059ff775485246999027b3197955'));

    const adapter = makeAdapter({ nativeSigner: false });
    try {
      expect(adapter.venue).toBe('opinion');
      expect(adapter.origin).toBe(OPINION_ORIGIN);
    } finally {
      adapter.close();
    }
  });

  it('rejects invalid credentials, addresses, origins, and secrets without leaking them', () => {
    const cases: Array<() => unknown> = [
      () => makeAdapter({ apiKey: '' }),
      () => makeAdapter({ apiKey: 'has space' }),
      () => makeAdapter({ apiKey: 'a'.repeat(257) }),
      () => makeAdapter({ privateKeyHex: '0x1234' }),
      () => makeAdapter({ privateKeyHex: `0x${'00'.repeat(32)}` }),
      () => makeAdapter({ privateKeyHex: `0x${SECP256K1_N.toString(16)}` }),
      () => makeAdapter({ address: OTHER_ADDRESS }),
      () => makeAdapter({ origin: 'http://openapi.opinion.trade' }),
      () => makeAdapter({ origin: 'https://openapi.opinion.trade/openapi' }),
      () => makeAdapter({ origin: 'https://user:pass@openapi.opinion.trade' }),
      () => makeAdapter({ origin: 'https://openapi.opinion.trade?a=1' }),
      () => makeAdapter({ exchangeAddress: OTHER_ADDRESS }),
      () => makeAdapter({ signatureType: 0, safeAddress: SAFE_ADDRESS }),
      () => makeAdapter({ signatureType: 2 }),
      () => makeAdapter({ signatureType: 2, safeAddress: SIGNER_ADDRESS }),
      () => makeAdapter({ taker: 'not-an-address' }),
      () => makeAdapter({ expirationSeconds: -1 }),
      () => makeAdapter({ expirationSeconds: 1.5 }),
      () => makeAdapter({ postOnly: 'true' as unknown as boolean }),
      () => makeAdapter({ nowMs: 'nope' as unknown as () => number }),
      () =>
        makeAdapter({
          signatureType: 2,
          safeAddress: SAFE_ADDRESS,
          nativeSigner: makeMockNativeSigner().signer,
        }),
    ];
    for (const run of cases) {
      expect(run).toThrow('Invalid Opinion credentials or options');
      try {
        run();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toContain(API_KEY);
        expect(msg).not.toContain(PRIVATE_KEY_HEX);
      }
    }
  });
});

describe('OpinionDirectAdapter native CtfOrderSigner discovery and ethers fallback', () => {
  it('auto-discovers ABI-validated CtfOrderSigner, zeroes key copy, owns and closes it', () => {
    const capturedCopies: Uint8Array[] = [];
    const mock = makeMockNativeSigner();
    class FakeCtfOrderSigner {
      readonly closed: boolean;
      readonly address: string;
      signOrder: OpinionCtfNativeSigner['signOrder'];
      close: OpinionCtfNativeSigner['close'];
      constructor(key: Uint8Array) {
        capturedCopies.push(key);
        expect(key.byteLength).toBe(32);
        expect(key[0]).toBe(0x42);
        this.closed = false;
        this.address = mock.signer.address!;
        this.signOrder = (d, o) => mock.signer.signOrder(d, o);
        this.close = () => mock.signer.close();
      }
    }
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: FakeCtfOrderSigner,
    } as ReturnType<typeof shared.nativeAddon>);

    const adapter = makeAdapter();
    expect(capturedCopies).toHaveLength(1);
    // Key copy passed to constructor is zeroed immediately in finally block.
    expect(capturedCopies[0]!.every((b) => b === 0)).toBe(true);

    const req = adapter.signOrder(BASE_ORDER, BASE_SPEC, 7);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.domain).toEqual({
      name: OPINION_DOMAIN_NAME,
      version: OPINION_DOMAIN_VERSION,
      chainId: OPINION_CHAIN_ID,
      verifyingContract: OPINION_CTF_EXCHANGE,
    });
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/openapi/order');
    expect(req.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      apikey: API_KEY,
    });
    const body = JSON.parse(req.body) as Record<string, unknown>;
    expect(body.topicId).toBe(42);
    expect(body.tokenId).toBe(TOKEN_ID);
    expect(body.makerAmount).toBe('4200000000000000000');
    expect(body.takerAmount).toBe('10000000000000000000');
    expect(body.currencyAddress).toBe(OPINION_USDT_BSC);
    expect(body.tradingMethod).toBe(2);
    expect(body.signature).toBe(body.sign);
    expect(body.timestamp).toBe(Math.floor(NOW_MS / 1_000));
    expect(body.nonce).toBe('0');
    expect(body.feeRateBps).toBe('0');
    expect(body.side).toBe('0');
    expect(body.signatureType).toBe('0');

    expect(
      verifyTypedData(
        {
          name: OPINION_DOMAIN_NAME,
          version: OPINION_DOMAIN_VERSION,
          chainId: OPINION_CHAIN_ID,
          verifyingContract: OPINION_CTF_EXCHANGE,
        },
        ETHERS_TYPES,
        {
          salt: body.salt,
          maker: body.maker,
          signer: body.signer,
          taker: body.taker,
          tokenId: body.tokenId,
          makerAmount: body.makerAmount,
          takerAmount: body.takerAmount,
          expiration: body.expiration,
          nonce: body.nonce,
          feeRateBps: body.feeRateBps,
          side: Number(body.side),
          signatureType: Number(body.signatureType),
        },
        body.signature as string,
      ),
    ).toBe(SIGNER_ADDRESS);

    expect(mock.isClosed()).toBe(false);
    adapter.close();
    expect(mock.isClosed()).toBe(true);
    // Calling close() again is a strict no-op.
    adapter.close();
    expect(() => adapter.signOrder(BASE_ORDER, BASE_SPEC, 8)).toThrow('Opinion adapter closed');
    expect(() => adapter.signCancel('ord-1')).toThrow('Opinion adapter closed');
  });

  it('falls back cleanly to ethers when native addon is missing, wrong ABI, or lacks CtfOrderSigner', () => {
    const addonVariants = [
      undefined,
      { ABI_VERSION: 2, RECORD_LEN: 192 },
      { ABI_VERSION: 1, RECORD_LEN: 128 },
      { ABI_VERSION: 1, RECORD_LEN: 192 },
    ];
    for (const addon of addonVariants) {
      nativeAddon.mockReturnValue(addon as ReturnType<typeof shared.nativeAddon>);
      const adapter = makeAdapter();
      try {
        const req = adapter.signOrder(
          { ...BASE_ORDER, side: 'sell', price: 0.65, size: 8 },
          BASE_SPEC,
          99,
        );
        const body = JSON.parse(req.body) as Record<string, unknown>;
        expect(body.side).toBe('1');
        expect(body.makerAmount).toBe('8000000000000000000');
        expect(body.takerAmount).toBe('5200000000000000000');
        const sig = body.signature as string;
        const s = BigInt(`0x${sig.slice(66, 130)}`);
        expect(s > 0n && s <= SECP256K1_HALF_N).toBe(true);
        expect(
          verifyTypedData(
            {
              name: OPINION_DOMAIN_NAME,
              version: OPINION_DOMAIN_VERSION,
              chainId: OPINION_CHAIN_ID,
              verifyingContract: OPINION_CTF_EXCHANGE,
            },
            ETHERS_TYPES,
            {
              salt: body.salt,
              maker: body.maker,
              signer: body.signer,
              taker: body.taker,
              tokenId: body.tokenId,
              makerAmount: body.makerAmount,
              takerAmount: body.takerAmount,
              expiration: body.expiration,
              nonce: body.nonce,
              feeRateBps: body.feeRateBps,
              side: Number(body.side),
              signatureType: Number(body.signatureType),
            },
            sig,
          ),
        ).toBe(SIGNER_ADDRESS);
      } finally {
        adapter.close();
      }
    }
  });

  it('supports Safe signatureType 2 via ethers fallback and matches Wallet oracle', async () => {
    const mock = makeMockNativeSigner();
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: function () {
        throw Error('should not instantiate native signer for signatureType 2');
      },
    } as ReturnType<typeof shared.nativeAddon>);

    const adapter = makeAdapter({
      signatureType: 2,
      safeAddress: SAFE_ADDRESS,
      expirationSeconds: 1_800_000_000,
      postOnly: true,
    });
    try {
      const req = adapter.signOrder(BASE_ORDER, BASE_SPEC, 123);
      const body = JSON.parse(req.body) as Record<string, unknown>;
      expect(body.maker).toBe(SAFE_ADDRESS);
      expect(body.signer).toBe(SIGNER_ADDRESS);
      expect(body.signatureType).toBe('2');
      expect(body.expiration).toBe('1800000000');
      expect(body.orderExpTime).toBe('1800000000');
      expect(body.postOnly).toBe(true);
      const wallet = new Wallet(PRIVATE_KEY_HEX);
      const expected = await wallet.signTypedData(
        {
          name: OPINION_DOMAIN_NAME,
          version: OPINION_DOMAIN_VERSION,
          chainId: OPINION_CHAIN_ID,
          verifyingContract: OPINION_CTF_EXCHANGE,
        },
        ETHERS_TYPES,
        {
          salt: body.salt,
          maker: body.maker,
          signer: body.signer,
          taker: body.taker,
          tokenId: body.tokenId,
          makerAmount: body.makerAmount,
          takerAmount: body.takerAmount,
          expiration: body.expiration,
          nonce: body.nonce,
          feeRateBps: body.feeRateBps,
          side: Number(body.side),
          signatureType: Number(body.signatureType),
        },
      );
      expect(body.signature).toBe(expected);
      expect(mock.calls).toHaveLength(0);
    } finally {
      adapter.close();
    }
  });

  it('does not close borrowed nativeSigner and handles throwing owned signer close idempotently', () => {
    const borrowed = makeMockNativeSigner();
    const a1 = makeAdapter({ nativeSigner: borrowed.signer });
    a1.signOrder(BASE_ORDER, BASE_SPEC, 1);
    a1.close();
    expect(borrowed.isClosed()).toBe(false);

    let closeCalls = 0;
    class ThrowingSigner {
      readonly address = SIGNER_ADDRESS;
      readonly closed = false;
      signOrder() {
        throw Error('unused');
      }
      close() {
        closeCalls++;
        throw Error('boom');
      }
    }
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: ThrowingSigner,
    } as ReturnType<typeof shared.nativeAddon>);

    const a2 = makeAdapter();
    expect(() => a2.close()).toThrow('Opinion signer close failed');
    expect(closeCalls).toBe(1);
    // Second close is idempotent and does not invoke close() again.
    expect(() => a2.close()).not.toThrow();
    expect(closeCalls).toBe(1);
  });

  it('zeroes key copy when native CtfOrderSigner constructor throws or fails validation', () => {
    let seenKey: Uint8Array | undefined;
    class FailingCtor {
      constructor(key: Uint8Array) {
        seenKey = key;
        throw Error('native init failed');
      }
    }
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: FailingCtor,
    } as ReturnType<typeof shared.nativeAddon>);
    expect(() => makeAdapter()).toThrow('Invalid Opinion credentials or options');
    expect(seenKey?.every((b) => b === 0)).toBe(true);

    let badCloseKey: Uint8Array | undefined;
    class MismatchedAddrSigner {
      readonly address = OTHER_ADDRESS;
      readonly closed = false;
      signOrder() {
        throw Error('unused');
      }
      close() {
        // no-op
      }
      constructor(key: Uint8Array) {
        badCloseKey = key;
      }
    }
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: MismatchedAddrSigner,
    } as ReturnType<typeof shared.nativeAddon>);
    expect(() => makeAdapter()).toThrow('Invalid Opinion credentials or options');
    expect(badCloseKey?.every((b) => b === 0)).toBe(true);

    // Missing close() method also fails cleanly as invalid credentials/options.
    class MissingCloseSigner {
      readonly address = SIGNER_ADDRESS;
      signOrder() {
        throw Error('unused');
      }
    }
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      CtfOrderSigner: MissingCloseSigner,
    } as ReturnType<typeof shared.nativeAddon>);
    expect(() => makeAdapter()).toThrow('Invalid Opinion credentials or options');
  });

  it('rejects tampered native signatures (wrong digest, wrong signer, high-S, invalid v)', () => {
    const base = makeMockNativeSigner();
    const cases: Array<OpinionCtfNativeSigner['signOrder']> = [
      (d, o) => ({ ...base.signer.signOrder(d, o), digest: `0x${'00'.repeat(32)}` }),
      (d, o) => ({ ...base.signer.signOrder(d, o), signer: OTHER_ADDRESS }),
      (d, o) => {
        const out = base.signer.signOrder(d, o);
        return { ...out, signature: highSTwinSignature(out.signature) };
      },
      (d, o) => {
        const out = base.signer.signOrder(d, o);
        return { ...out, signature: `${out.signature.slice(0, 130)}00` };
      },
      (d, o) => {
        const out = base.signer.signOrder(d, o);
        const badByte = out.signature.slice(2, 4) === '00' ? 'ff' : '00';
        return { ...out, signature: `0x${badByte}${out.signature.slice(4)}` };
      },
    ];
    for (const signOrder of cases) {
      const adapter = makeAdapter({
        nativeSigner: { address: SIGNER_ADDRESS, closed: false, signOrder, close: () => {} },
      });
      try {
        expect(() => adapter.signOrder(BASE_ORDER, BASE_SPEC, 5)).toThrow(
          'Opinion order signing failed',
        );
      } finally {
        adapter.close();
      }
    }
  });

  it('enforces mid-call close guards during native signing and clock reads', () => {
    const holder: { adapter?: InstanceType<typeof OpinionDirectAdapter> } = {};
    const base = makeMockNativeSigner();
    holder.adapter = makeAdapter({
      nativeSigner: {
        address: SIGNER_ADDRESS,
        closed: false,
        signOrder(d, o) {
          const out = base.signer.signOrder(d, o);
          holder.adapter?.close();
          return out;
        },
        close: () => {},
      },
    });
    expect(() => holder.adapter?.signOrder(BASE_ORDER, BASE_SPEC, 1)).toThrow(
      'Opinion adapter closed',
    );

    let clockCalls = 0;
    const holder2: { adapter?: InstanceType<typeof OpinionDirectAdapter> } = {};
    holder2.adapter = makeAdapter({
      nativeSigner: false,
      nowMs() {
        clockCalls++;
        holder2.adapter?.close();
        return NOW_MS;
      },
    });
    expect(() => holder2.adapter?.signOrder(BASE_ORDER, BASE_SPEC, 2)).toThrow(
      'Opinion adapter closed',
    );
    expect(clockCalls).toBe(1);
  });

  it('uses spec.extra.tokenId when provided and rejects invalid specs/orders', () => {
    const adapter = makeAdapter({ nativeSigner: false });
    try {
      const overrideToken = '555666777888999';
      const req = adapter.signOrder(
        { ...BASE_ORDER, outcomeId: 'YES' },
        { ...BASE_SPEC, outcomeId: 'YES', extra: { tokenId: overrideToken } },
        10,
      );
      expect(JSON.parse(req.body).tokenId).toBe(overrideToken);

      expect(() =>
        adapter.signOrder(BASE_ORDER, { ...BASE_SPEC, extra: { tokenId: 'bad' } }, 11),
      ).toThrow('Opinion order signing failed');
      expect(() =>
        adapter.signOrder(BASE_ORDER, { ...BASE_SPEC, extra: { tokenId: null } }, 11),
      ).toThrow('Opinion order signing failed');
      // P1-1: Conflicting numeric outcomeId and spec.extra.tokenId must be rejected.
      expect(() =>
        adapter.signOrder(
          { ...BASE_ORDER, outcomeId: '123' },
          { ...BASE_SPEC, outcomeId: '123', extra: { tokenId: '456' } },
          11,
        ),
      ).toThrow('Opinion order signing failed');
      expect(() =>
        adapter.signOrder(
          { ...BASE_ORDER, outcomeId: '0123' },
          { ...BASE_SPEC, outcomeId: '0123', extra: { tokenId: '123' } },
          11,
        ),
      ).toThrow('Opinion order signing failed');
      expect(
        JSON.parse(
          adapter.signOrder(
            { ...BASE_ORDER, outcomeId: '123' },
            { ...BASE_SPEC, outcomeId: '123', extra: { tokenId: '123' } },
            11,
          ).body,
        ).tokenId,
      ).toBe('123');
      // P1-3: Sub-6-decimal prices that would round and inflate signed share count must be rejected.
      const subMicroSpec: MarketExecutionSpec = { ...BASE_SPEC, tickSize: '0.0000001' };
      expect(() =>
        adapter.signOrder(
          { ...BASE_ORDER, side: 'buy', price: 0.0000014, size: 10 },
          subMicroSpec,
          12,
        ),
      ).toThrow('Opinion order signing failed');
      expect(() =>
        adapter.signOrder(
          { ...BASE_ORDER, side: 'buy', price: 0.4200005, size: 10 },
          subMicroSpec,
          12,
        ),
      ).toThrow('Opinion order signing failed');
      expect(() =>
        adapter.signOrder(
          { ...BASE_ORDER, side: 'sell', price: 0.0000014, size: 10 },
          subMicroSpec,
          12,
        ),
      ).toThrow('Opinion order signing failed');
      const exactMicroBody = JSON.parse(
        adapter.signOrder(
          { ...BASE_ORDER, side: 'buy', price: 0.000001, size: 10 },
          subMicroSpec,
          12,
        ).body,
      ) as Record<string, unknown>;
      expect(exactMicroBody.makerAmount).toBe('10000000000000');
      expect(exactMicroBody.takerAmount).toBe('10000000000000000000');
      expect(() => adapter.signOrder({ ...BASE_ORDER, price: 0.425 }, BASE_SPEC, 12)).toThrow(
        'Opinion order signing failed',
      );
      expect(() => adapter.signOrder({ ...BASE_ORDER, size: 0.5 }, BASE_SPEC, 13)).toThrow(
        'Opinion order signing failed',
      );
      expect(() =>
        adapter.signOrder(BASE_ORDER, { ...BASE_SPEC, venue: 'polymarket' }, 14),
      ).toThrow('Opinion order signing failed');
      expect(() =>
        adapter.signOrder(BASE_ORDER, { ...BASE_SPEC, exchangeContract: OTHER_ADDRESS }, 15),
      ).toThrow('Opinion order signing failed');
      expect(() =>
        adapter.signOrder(
          { ...BASE_ORDER, marketId: 'abc' },
          { ...BASE_SPEC, marketId: 'abc' },
          16,
        ),
      ).toThrow('Opinion order signing failed');
    } finally {
      adapter.close();
    }
  });
});

describe('OpinionDirectAdapter strict fail-closed receipt parsing', () => {
  const adapter = makeAdapter({ nativeSigner: false });

  it('parses valid open, partial, filled, canceled, expired, and rejected receipts', () => {
    expect(adapter.parseOrder(makeOrderReceipt(), BASE_ORDER)).toEqual({
      accepted: true,
      venueOrderId: 'opinion-ord-1',
    });

    expect(
      adapter.parseOrder(
        makeOrderReceipt({
          status: 1,
          statusEnum: 'PartiallyFilled',
          filledShares: '4',
          filledAmount: '1.64',
        }),
        BASE_ORDER,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: 'opinion-ord-1',
      fills: [{ fillId: 'opinion-ord-1', size: 4, price: 0.41 }],
    });

    expect(
      adapter.parseOrder(
        makeOrderReceipt({
          status: 2,
          statusEnum: 'Finished',
          price: '0.4200',
          orderShares: '10.00',
          filledShares: '10',
          filledAmount: '4.12',
          trades: [
            { tradeNo: 't-1', shares: '4', price: '0.40', amount: '1.60' },
            { tradeNo: 't-2', shares: '6', price: '0.42', amount: '2.52' },
          ],
        }),
        BASE_ORDER,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: 'opinion-ord-1',
      fills: [
        { fillId: 't-1', size: 4, price: 0.4 },
        { fillId: 't-2', size: 6, price: 0.42 },
      ],
    });

    expect(
      adapter.parseOrder(
        makeOrderReceipt({
          status: 3,
          statusEnum: 'Canceled',
          filledShares: '0',
          filledAmount: '0',
        }),
        BASE_ORDER,
      ),
    ).toEqual({
      accepted: false,
      venueOrderId: 'opinion-ord-1',
    });

    expect(
      adapter.parseOrder(
        makeOrderReceipt({
          status: 4,
          statusEnum: 'Expired',
          filledShares: '2',
          filledAmount: '0.84',
        }),
        BASE_ORDER,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: 'opinion-ord-1',
      fills: [{ fillId: 'opinion-ord-1', size: 2, price: 0.42 }],
    });

    expect(
      adapter.parseOrder(
        makeOrderReceipt({
          orderId: '',
          status: 5,
          statusEnum: 'Failed',
          filledShares: '0',
          filledAmount: '0',
        }),
        BASE_ORDER,
      ),
    ).toEqual({ accepted: false });
  });

  it('reconciles trades with price-only or amount-only entries and rejects mismatches', () => {
    expect(
      adapter.parseOrder(
        makeOrderReceipt({
          status: 2,
          statusEnum: 'Finished',
          filledShares: '10',
          filledAmount: '4.10',
          trades: [
            { tradeNo: 't-1', shares: '5', price: '0.40' },
            { txHash: '0xabc', shares: '5', amount: '2.10' },
          ],
        }),
        BASE_ORDER,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: 'opinion-ord-1',
      fills: [
        { fillId: 't-1', size: 5, price: 0.4 },
        { fillId: '0xabc', size: 5, price: 0.42 },
      ],
    });

    const badReceipts = [
      // Mismatched echoed identity on rejected path.
      makeOrderReceipt({ orderId: '', status: 5, statusEnum: 'Failed', marketId: 99 }),
      makeOrderReceipt({ orderId: '', status: 5, statusEnum: 'Failed', side: 2, sideEnum: 'Sell' }),
      makeOrderReceipt({ orderId: '', status: 5, statusEnum: 'Failed', price: '0.50' }),
      makeOrderReceipt({ orderId: '', status: 5, statusEnum: 'Failed', orderShares: '9' }),
      // Live orderId or fill evidence on rejected path.
      makeOrderReceipt({ orderId: 'live-1', status: 5, statusEnum: 'Failed' }),
      makeOrderReceipt({ orderId: '', status: 5, statusEnum: 'Failed', filledShares: '1' }),
      makeOrderReceipt({ orderId: '', status: 5, statusEnum: 'Failed', filledAmount: '0.42' }),
      makeOrderReceipt({
        orderId: '',
        status: 5,
        statusEnum: 'Failed',
        trades: [{ tradeNo: 't-1', shares: '1', price: '0.42' }],
      }),
      // Contradictory statuses & envelope codes.
      makeOrderReceipt({ status: 1, statusEnum: 'Finished' }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Pending',
        filledShares: '10',
        filledAmount: '4.2',
      }),
      makeOrderReceipt({ status: 3, statusEnum: 'Expired' }),
      makeOrderReceipt({ status: 5, statusEnum: 'Pending', orderId: '' }),
      makeOrderReceipt({ status: 99, statusEnum: undefined }),
      makeOrderReceipt({ status: undefined, statusEnum: 'Mystery' }),
      makeOrderReceipt({
        status: 1,
        statusEnum: 'Pending',
        filledShares: '10',
        filledAmount: '4.2',
      }),
      makeOrderReceipt({ status: 2, statusEnum: 'Finished', filledShares: '0', filledAmount: '0' }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '5',
        filledAmount: '2.1',
      }),
      makeOrderReceipt({
        status: 3,
        statusEnum: 'Canceled',
        filledShares: '10',
        filledAmount: '4.2',
      }),
      makeOrderReceipt({ status: 1, statusEnum: 'PartiallyFilled', filledShares: '0' }),
      makeOrderReceipt({ status: 1, statusEnum: 'Pending', error: 'boom' }),
      makeOrderReceipt({}, { errno: 0, code: 1 }),
      makeOrderReceipt({}, { errno: 100, errmsg: 'fail' }),
      makeOrderReceipt({}, { errmsg: 'unexpected' }),
      // Echoed field mismatches on filled/open paths.
      makeOrderReceipt({ marketId: 7 }),
      makeOrderReceipt({ side: 2, sideEnum: 'Sell' }),
      makeOrderReceipt({ side: 1, sideEnum: 'Sell' }),
      makeOrderReceipt({ tradingMethod: 1, tradingMethodEnum: 'Market' }),
      makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'No' }),
      makeOrderReceipt({ tokenId: '12345' }),
      makeOrderReceipt({ price: '0.43' }),
      makeOrderReceipt({ orderShares: '11' }),
      // Execution price / quantity / trade reconciliation failures.
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: undefined,
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '0',
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '4.30',
      }), // BUY above limit
      makeOrderReceipt({
        status: 1,
        statusEnum: 'Pending',
        filledShares: '0',
        filledAmount: '0.50',
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '4.20',
        trades: [],
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '4.20',
        trades: [{ tradeNo: 't-1', shares: '4', price: '0.42', amount: '1.68' }], // share sum mismatch
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '4.20',
        trades: [
          { tradeNo: 't-1', shares: '5', price: '0.40', amount: '2.00' },
          { tradeNo: 't-2', shares: '5', price: '0.40', amount: '2.00' },
        ], // notional sum 4.00 != 4.20
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '4.20',
        trades: [
          { tradeNo: 't-1', shares: '5', price: '0.40', amount: '2.50' }, // bad product
          { tradeNo: 't-2', shares: '5', price: '0.34', amount: '1.70' },
        ],
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '4.20',
        trades: [
          { tradeNo: 'dup', shares: '5', price: '0.42' },
          { tradeNo: 'dup', shares: '5', price: '0.42' },
        ],
      }),
      makeOrderReceipt({
        status: 2,
        statusEnum: 'Finished',
        filledShares: '10',
        filledAmount: '4.20',
        trades: [
          { tradeNo: 't-1', shares: '5', price: '0.44' }, // trade above buy limit
          { tradeNo: 't-2', shares: '5', price: '0.40' },
        ],
      }),
      makeResponse({ errno: 0, errmsg: '', result: {} }),
      makeResponse({ errno: 0, errmsg: '', result: { orderData: null } }),
      makeResponse({ errno: 0, errmsg: '', result: { orderData: {} } }, 500),
      { status: 200, body: Buffer.from('not-json') },
    ];
    for (const res of badReceipts) {
      expect(() => adapter.parseOrder(res, BASE_ORDER)).toThrow('Invalid venue response');
    }

    // SELL below limit is rejected.
    const sellOrder: DirectOrder = { ...BASE_ORDER, side: 'sell', price: 0.6 };
    expect(() =>
      adapter.parseOrder(
        makeOrderReceipt({
          status: 2,
          statusEnum: 'Finished',
          side: 2,
          sideEnum: 'Sell',
          price: '0.6',
          filledShares: '10',
          filledAmount: '5.9',
        }),
        sellOrder,
      ),
    ).toThrow('Invalid venue response');

    // Sparse trades array is rejected.
    const sparseTrades: unknown[] = [];
    sparseTrades[1] = { tradeNo: 't-1', shares: '10', price: '0.42' };
    expect(() =>
      adapter.parseOrder(
        makeOrderReceipt({
          status: 2,
          statusEnum: 'Finished',
          filledShares: '10',
          filledAmount: '4.2',
          trades: sparseTrades,
        }),
        BASE_ORDER,
      ),
    ).toThrow('Invalid venue response');

    // P1-2: Echoed outcome side (outcomeSide / outcomeSideEnum / outcome) must match YES/NO orders.
    const yesOrder: DirectOrder = { ...BASE_ORDER, outcomeId: 'YES' };
    const noOrder: DirectOrder = { ...BASE_ORDER, outcomeId: 'NO' };
    expect(
      adapter.parseOrder(
        makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'Yes', outcome: 'Yes' }),
        yesOrder,
      ),
    ).toEqual({ accepted: true, venueOrderId: 'opinion-ord-1' });
    expect(
      adapter.parseOrder(
        makeOrderReceipt({ outcomeSide: 2, outcomeSideEnum: 'No', outcome: 'No' }),
        noOrder,
      ),
    ).toEqual({ accepted: true, venueOrderId: 'opinion-ord-1' });
    expect(
      adapter.parseOrder(
        makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'Yes', outcome: 'BTC > 100k' }),
        yesOrder,
      ),
    ).toEqual({ accepted: true, venueOrderId: 'opinion-ord-1' });
    const outcomeMismatchReceipts = [
      makeOrderReceipt({ outcomeSide: 2, outcomeSideEnum: 'No' }),
      makeOrderReceipt({ outcomeSide: undefined, outcomeSideEnum: undefined, outcome: 'No' }),
      makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'Yes', outcome: 'No' }),
      makeOrderReceipt({ outcomeSide: undefined, outcomeSideEnum: undefined }),
      makeOrderReceipt({
        orderId: '',
        status: 5,
        statusEnum: 'Failed',
        outcomeSide: 2,
        outcomeSideEnum: 'No',
      }),
      makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'Yes', outcome: '   ' }),
      makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'Yes', outcome: 1 }),
    ];
    for (const res of outcomeMismatchReceipts) {
      expect(() => adapter.parseOrder(res, yesOrder)).toThrow('Invalid venue response');
    }
    expect(() =>
      adapter.parseOrder(makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'Yes' }), noOrder),
    ).toThrow('Invalid venue response');
    expect(() =>
      adapter.parseOrder(
        makeOrderReceipt({ outcomeSide: 1, outcomeSideEnum: 'Yes', outcome: 'No' }),
        BASE_ORDER,
      ),
    ).toThrow('Invalid venue response');

    // P1-5: Zero filledAmount with positive filledShares must fail closed even within 1e-6 tolerance.
    expect(() =>
      adapter.parseOrder(
        makeOrderReceipt({
          status: 1,
          statusEnum: 'PartiallyFilled',
          filledShares: '0.000001',
          filledAmount: '0',
          trades: [{ tradeNo: 't-dust', shares: '0.000001', price: '0.42' }],
        }),
        BASE_ORDER,
      ),
    ).toThrow('Invalid venue response');
    expect(() =>
      adapter.parseOrder(
        makeOrderReceipt({
          status: 1,
          statusEnum: 'PartiallyFilled',
          filledShares: '0.000001',
          filledAmount: '0.000000',
          trades: [{ tradeNo: 't-dust-zero', shares: '0.000001', price: '0.42' }],
        }),
        BASE_ORDER,
      ),
    ).toThrow('Invalid venue response');
  });
});

describe('OpinionDirectAdapter strict fail-closed cancel parsing', () => {
  const adapter = makeAdapter({ nativeSigner: false });

  it('signs POST /openapi/order/cancel and rejects a mismatched orderId', () => {
    const req = adapter.signCancel('opinion-ord-1');
    expect(req).toEqual({
      method: 'POST',
      path: '/openapi/order/cancel',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        apikey: API_KEY,
      },
      body: JSON.stringify({ orderId: 'opinion-ord-1' }),
    });

    expect(
      adapter.parseCancel(
        makeResponse({ errno: 0, errmsg: '', result: { orderId: 'opinion-ord-1', result: true } }),
        'opinion-ord-1',
      ),
    ).toBe(true);
    expect(
      adapter.parseCancel(
        makeResponse({
          errno: 0,
          errmsg: '',
          result: { orderId: 'opinion-ord-1', result: true, status: 3, statusEnum: 'Canceled' },
        }),
        'opinion-ord-1',
      ),
    ).toBe(true);
    expect(
      adapter.parseCancel(
        makeResponse({ errno: 0, errmsg: '', result: { orderId: 'opinion-ord-1', result: false } }),
        'opinion-ord-1',
      ),
    ).toBe(false);
    expect(
      adapter.parseCancel(
        makeResponse({
          errno: 0,
          errmsg: '',
          result: { orderId: 'opinion-ord-1', result: false, error: 'too late' },
        }),
        'opinion-ord-1',
      ),
    ).toBe(false);

    // The venue's own reply has no orderId. Without our id, nothing says which order it answers.
    const withoutId = makeResponse({ errno: 0, errmsg: '', result: { result: true } });
    expect(adapter.parseCancel(withoutId, 'opinion-ord-1')).toBe(true);
    expect(() => adapter.parseCancel(withoutId)).toThrow('Invalid venue response');

    const invalidCancels = [
      // Mismatched orderId on confirmed cancel.
      makeResponse({ errno: 0, errmsg: '', result: { orderId: 'other-ord', result: true } }),
      makeResponse({ errno: 0, errmsg: '', result: { orderId: '', result: true } }),
      makeResponse({ errno: 0, errmsg: '', result: { orderId: 'other-ord', result: false } }),
      // Contradictory error fields / statuses.
      makeResponse({
        errno: 0,
        errmsg: 'failed',
        result: { orderId: 'opinion-ord-1', result: true },
      }),
      makeResponse({ errno: 0, msg: 'failed', result: { orderId: 'opinion-ord-1', result: true } }),
      makeResponse({
        errno: 0,
        error: 'failed',
        result: { orderId: 'opinion-ord-1', result: true },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, error: 'bad' },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, errmsg: 'bad' },
      }),
      makeResponse({ errno: 1, errmsg: 'bad', result: { orderId: 'opinion-ord-1', result: true } }),
      makeResponse({ errno: 0, code: 1, result: { orderId: 'opinion-ord-1', result: true } }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, status: 1 },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, status: 4 },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, canceled: false },
      }),
      // P1-4: Non-boolean or contradictory cancel indicator flags must fail closed.
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, canceled: 'false' },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, canceled: 0 },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, cancelled: 'false' },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, cancelled: false },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, success: 'false' },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, success: false },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, ok: 0 },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, ok: false },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: true, canceled: null },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: false, canceled: 'true' },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: false, ok: 1 },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        canceled: 'false',
        result: { orderId: 'opinion-ord-1', result: true },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        success: false,
        result: { orderId: 'opinion-ord-1', result: true },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: false, status: 'Canceled' },
      }),
      makeResponse({
        errno: 0,
        errmsg: '',
        result: { orderId: 'opinion-ord-1', result: false, canceled: true },
      }),
      makeResponse({ errno: 1001, errmsg: 'not found' }),
      makeResponse({ errno: 0, errmsg: '', result: null }),
      makeResponse({ errno: 0, errmsg: '', result: { orderId: 'opinion-ord-1' } }),
      makeResponse({ errno: 0, errmsg: '', result: { orderId: 'opinion-ord-1', result: 'true' } }),
      makeResponse(
        { errno: 0, errmsg: '', result: { orderId: 'opinion-ord-1', result: true } },
        503,
      ),
      { status: 200, body: Buffer.from('{') },
    ];
    for (const res of invalidCancels) {
      expect(() => adapter.parseCancel(res, 'opinion-ord-1')).toThrow('Invalid venue response');
    }

    expect(
      adapter.parseCancel(
        makeResponse({
          errno: 0,
          errmsg: '',
          result: {
            orderId: 'opinion-ord-1',
            result: true,
            canceled: true,
            cancelled: true,
            success: true,
            ok: true,
          },
        }),
        'opinion-ord-1',
      ),
    ).toBe(true);
    expect(
      adapter.parseCancel(
        makeResponse({
          errno: 0,
          errmsg: '',
          result: {
            orderId: 'opinion-ord-1',
            result: false,
            canceled: false,
            cancelled: false,
            success: false,
            ok: false,
          },
        }),
        'opinion-ord-1',
      ),
    ).toBe(false);

    expect(() =>
      adapter.parseCancel(
        makeResponse({ errno: 0, errmsg: '', result: { orderId: 'opinion-ord-1', result: true } }),
        '   ',
      ),
    ).toThrow('Invalid venue response');
  });
});

describe('OpinionDirectAdapter adversarial boundary inputs', () => {
  it('fails closed on null, bad types, extreme floats, blank/control IDs, and lone surrogates', () => {
    const adapter = makeAdapter({ nativeSigner: false });
    try {
      const badOrders: unknown[] = [
        null,
        undefined,
        [],
        { ...BASE_ORDER, id: '' },
        { ...BASE_ORDER, id: '  lead' },
        { ...BASE_ORDER, id: 'bad\nctrl' },
        { ...BASE_ORDER, id: '..' },
        { ...BASE_ORDER, id: 'bad\uD800surrogate' },
        { ...BASE_ORDER, price: Number.NaN },
        { ...BASE_ORDER, price: Number.POSITIVE_INFINITY },
        { ...BASE_ORDER, price: -0.5 },
        { ...BASE_ORDER, price: 0 },
        { ...BASE_ORDER, price: 1 },
        { ...BASE_ORDER, price: 1e-300 },
        { ...BASE_ORDER, size: Number.NaN },
        { ...BASE_ORDER, size: Number.POSITIVE_INFINITY },
        { ...BASE_ORDER, size: 1e300 },
        { ...BASE_ORDER, size: 0 },
        { ...BASE_ORDER, side: 'hold' },
        { ...BASE_ORDER, marketId: '0' },
        { ...BASE_ORDER, marketId: '01' },
      ];
      for (const bad of badOrders) {
        expect(() => adapter.signOrder(bad as DirectOrder, BASE_SPEC, 1)).toThrow(
          'Opinion order signing failed',
        );
      }

      const badSalts: unknown[] = [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '1', null];
      for (const badSalt of badSalts) {
        expect(() => adapter.signOrder(BASE_ORDER, BASE_SPEC, badSalt as number)).toThrow(
          'Opinion order signing failed',
        );
      }

      const badCancelIds: unknown[] = ['', ' ', '\t', 'a\u0000b', '.', '..', 'a\uD800', null, 42];
      for (const badId of badCancelIds) {
        expect(() => adapter.signCancel(badId as string)).toThrow('Opinion cancel signing failed');
      }

      // Parse paths also fail closed on bad types / non-Buffer bodies.
      expect(() =>
        adapter.parseOrder({ status: 200, body: '{}' as unknown as Buffer }, BASE_ORDER),
      ).toThrow('Invalid venue response');
      expect(() => adapter.parseOrder(makeResponse(null), BASE_ORDER)).toThrow(
        'Invalid venue response',
      );
      expect(() => adapter.parseOrder(makeResponse([]), BASE_ORDER)).toThrow(
        'Invalid venue response',
      );
      expect(() =>
        adapter.parseOrder(makeOrderReceipt(), { ...BASE_ORDER, price: Number.POSITIVE_INFINITY }),
      ).toThrow('Invalid venue response');
      expect(() => adapter.parseOrder(makeOrderReceipt(), { ...BASE_ORDER, size: 1e300 })).toThrow(
        'Invalid venue response',
      );
    } finally {
      adapter.close();
    }
  });
});

describe('OpinionDirectAdapter DirectSession integration', () => {
  it('places, records fill, and cancels through DirectSession and WarmVenuePool', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opinion-direct-'));
    const adapter = makeAdapter({ nativeSigner: false });
    const seenPaths: string[] = [];
    const transport: VenueTransport = {
      warmup: async () => {},
      request: async (req) => {
        seenPaths.push(`${req.method} ${req.origin}${req.path}`);
        if (req.path === '/openapi/order') {
          return makeOrderReceipt({
            orderId: 'opinion-live-1',
            status: 2,
            statusEnum: 'Finished',
            filledShares: '10',
            filledAmount: '4.2',
          });
        }
        return makeResponse({
          errno: 0,
          errmsg: '',
          result: { orderId: 'opinion-live-1', result: true },
        });
      },
      close: () => {},
    };

    const { generateKeyPairSync, sign } = await import('node:crypto');
    const specKeys = generateKeyPairSync('ed25519');
    const canonicalPayload = JSON.stringify(BASE_SPEC, (_, v: unknown) => {
      if (!v || typeof v !== 'object') return v;
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    });
    const sig = sign(
      null,
      Buffer.from('predictefy.direct.market-spec.v1\n' + canonicalPayload),
      specKeys.privateKey,
    ).toString('base64url');
    const signedSpec = { payload: BASE_SPEC, kid: 'k1', alg: 'Ed25519' as const, sig };

    const leaseClient = new DirectLeaseClient({
      baseUrl: 'https://exec.example',
      wallNow: () => NOW_MS,
      monotonicNow: () => 0,
      fetchFn: async () =>
        Response.json(
          {
            success: true,
            data: {
              leaseId: 'lease-op-1',
              leaseTag: 1,
              epoch: 1,
              expiresAt: new Date(NOW_MS + 60_000).toISOString(),
              serverNowMs: NOW_MS,
            },
          },
          { status: 201 },
        ),
    });
    const engine = new DirectEngine({ leaseClient, accountId: 'acct-1' });
    await engine.acquire({
      venue: adapter.venue,
      ttlSec: 60,
      exposureSlice: 100,
      filledSlice: 100,
      idempotencyKey: 'lease-op-1',
    });

    const wal = new DirectWal(join(dir, 'orders'));
    const pool = new WarmVenuePool({ allowedOrigins: [OPINION_ORIGIN], transport });
    const copies: unknown[] = [];
    const session = new DirectSession({
      engine,
      wal,
      pool,
      adapter,
      marketSpecs: {
        get: () => signedSpec,
        keysByKid: new Map([['k1', specKeys.publicKey]]),
      },
      dropCopies: {
        enqueue: (c) => {
          copies.push(c);
        },
      },
      killSwitch: () => ({
        halts: [],
        breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
      }),
      nowMs: () => NOW_MS,
    });

    try {
      const result = await session.placeOrder(BASE_ORDER);
      expect(result).toEqual({
        accepted: true,
        venueOrderId: 'opinion-live-1',
        fills: [{ fillId: 'opinion-live-1', size: 10, price: 0.42 }],
      });
      const canceled = await session.cancelOrder('opinion-live-1');
      expect(canceled).toBe(true);
      expect(seenPaths).toEqual([
        `POST ${OPINION_ORIGIN}/openapi/order`,
        `POST ${OPINION_ORIGIN}/openapi/order/cancel`,
      ]);
      expect(copies).toHaveLength(0); // flush runs via setImmediate or explicit call
      await session.flushDropCopies();
      expect(copies.length).toBeGreaterThanOrEqual(3);
    } finally {
      session.close();
      adapter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
