import { describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Signature, TypedDataEncoder, verifyTypedData } from 'ethers';
import * as shared from '../src/direct-transport/adapters/shared.js';
import { DirectEngine, DirectLeaseClient } from '../src/direct/index.js';
import type {
  DirectOrder,
  MarketExecutionSpec,
  VenueDirectAdapter,
  VenueTransport,
} from '../src/direct-transport/index.js';
import type {
  HyperliquidDirectAdapterOptions,
  HyperliquidNativeSigner,
} from '../src/venue-accounts/hyperliquid.js';

// Exercise both native auto-discovery and JS ethers fallback regardless of host binary presence.
const nativeAddon = jest.fn<typeof shared.nativeAddon>();
jest.unstable_mockModule('../src/direct-transport/adapters/shared.js', () => ({
  ...shared,
  nativeAddon,
}));

const { HyperliquidDirectAdapter } = await import('../src/venue-accounts/hyperliquid.js');
const { DirectSession, DirectWal, WarmVenuePool } =
  await import('../src/direct-transport/index.js');

// Hardhat account 0 (public test key, never funded on any real chain).
const HL_PRIV_KEY_HEX = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const HL_PRIV_KEY_BYTES = Buffer.from(HL_PRIV_KEY_HEX.slice(2), 'hex');
const HL_OWNER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const HL_OWNER_LOWER = HL_OWNER.toLowerCase();
const HL_VAULT_MIXED = '0x1234567890AbcdEF1234567890aBcdef12345678';
const HL_CLOID_OTHER = '0xAABBCCDDEEFF00112233445566778899';
const HL_KEY_CANARY = 'HL_SECRET_KEY_CANARY_DO_NOT_LEAK_77';
const HL_L1_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: '0x0000000000000000000000000000000000000000',
} as const;
const HL_L1_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' },
  ],
};
const NOW = 1_700_000_000_001;

const baseOrder: DirectOrder = {
  id: 'order-key-1',
  marketId: 'hl-outcome-0',
  outcomeId: '100000000',
  side: 'buy',
  price: 0.45,
  size: 10,
};

const baseSpec: MarketExecutionSpec = {
  version: 1,
  venue: 'hyperliquid',
  marketId: baseOrder.marketId,
  outcomeId: baseOrder.outcomeId,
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

// Golden cloid for (Hardhat account 0, 'order-key-1') from crates/exec-core-napi/ci/smoke.cjs.
const EXPECTED_CLOID_ORDER_1 = '0xf846881798ca76d23ea0e1863af94ec2';

const response = (value: unknown, status = 200) => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
});

const adapterFor = (extra: Partial<HyperliquidDirectAdapterOptions> = {}) =>
  new HyperliquidDirectAdapter({
    privateKey: HL_PRIV_KEY_HEX,
    nowMs: () => NOW,
    ...extra,
  });

const decodeBody = (req: { body?: Buffer | string }) => {
  if (req.body === undefined) throw new Error('expected request body');
  return JSON.parse(typeof req.body === 'string' ? req.body : req.body.toString('utf8')) as Record<
    string,
    unknown
  >;
};

const restingReceipt = (oid: number | string = 987654321, cloid?: string) => ({
  status: 'ok',
  response: {
    type: 'order',
    data: {
      statuses: [{ resting: { oid, ...(cloid !== undefined ? { cloid } : {}) } }],
    },
  },
});

const filledReceipt = (
  oid: number | string = 987654322,
  totalSz: string | number = '10',
  avgPx: string | number = '0.44',
  extra: Record<string, unknown> = {},
) => ({
  status: 'ok',
  response: {
    type: 'order',
    data: {
      statuses: [{ filled: { oid, totalSz, avgPx, ...extra } }],
    },
  },
});

const cancelSuccessReceipt = () => ({
  status: 'ok',
  response: {
    type: 'cancel',
    data: {
      statuses: ['success'],
    },
  },
});

function makeMockNativeSigner(
  overrides: Partial<HyperliquidNativeSigner> = {},
): HyperliquidNativeSigner {
  const sig = {
    connectionId: `0x${'11'.repeat(32)}`,
    digest: `0x${'22'.repeat(32)}`,
    r: '0xb217daa13d3ca82e301008b04a7311adc7173d67f680f49850fa29390fb590f7',
    s: '0x6569e510ab27a228f85affafc902cfbfe43e30e2ce09ddf4192a693e8b5a9f3f',
    v: 27,
  };
  return {
    isClosed: false,
    address: HL_OWNER_LOWER,
    signOrderAction: jest.fn(() => sig),
    signCancelAction: jest.fn(() => sig),
    signCancelByCloidAction: jest.fn(() => sig),
    close: jest.fn(),
    ...overrides,
  };
}

describe('HyperliquidDirectAdapter golden parity and domain selection', () => {
  it('matches Rust exec-core mainnet limit order golden vector when deriveCloid is false', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({ isMainnet: true, deriveCloid: false });
    expect(adapter.venue).toBe('hyperliquid');
    expect(adapter.origin).toBe('https://api.hyperliquid.xyz');
    const req = adapter.signOrder(baseOrder, baseSpec, 1);
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/exchange');
    expect(req.headers).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
    });
    const body = decodeBody(req);
    expect(body).toEqual({
      action: {
        type: 'order',
        orders: [
          {
            a: 100_000_000,
            b: true,
            p: '0.45',
            s: '10',
            r: false,
            t: { limit: { tif: 'Gtc' } },
          },
        ],
        grouping: 'na',
      },
      nonce: NOW,
      signature: {
        r: '0xb217daa13d3ca82e301008b04a7311adc7173d67f680f49850fa29390fb590f7',
        s: '0x6569e510ab27a228f85affafc902cfbfe43e30e2ce09ddf4192a693e8b5a9f3f',
        v: 27,
      },
    });
    adapter.close();
  });

  it('matches Rust exec-core testnet ALO order with vault and expiresAfter', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({
      isMainnet: false,
      tif: 'Alo',
      reduceOnly: true,
      deriveCloid: false,
      vaultAddress: HL_VAULT_MIXED,
      expiresAfterMs: 59_998,
      nowMs: () => 1_700_000_000_002,
    });
    expect(adapter.origin).toBe('https://api.hyperliquid-testnet.xyz');
    const req = adapter.signOrder(
      {
        ...baseOrder,
        outcomeId: '100000001',
        side: 'sell',
        price: 0.625,
        size: 25.5,
      },
      {
        ...baseSpec,
        outcomeId: '100000001',
        tickSize: '0.001',
      },
      2,
    );
    const body = decodeBody(req);
    expect(body.nonce).toBe(1_700_000_000_002);
    expect(body.vaultAddress).toBe(HL_VAULT_MIXED.toLowerCase());
    expect(body.expiresAfter).toBe(1_700_000_060_000);
    expect(body.signature).toEqual({
      r: '0x8c9a1181e52edfa76181872da3a58f708d5c450339e327450dc068998553e45c',
      s: '0x7aaa30efad0188ee7706b964c36b6b2fd68690233bb7def5dfdbaf5e4369475a',
      v: 27,
    });
    adapter.close();
  });

  it('matches Rust exec-core cancel and cancelByCloid golden vectors', () => {
    nativeAddon.mockReturnValue(undefined);
    const cancelAdapter = adapterFor({
      isMainnet: true,
      nowMs: () => 1_700_000_000_007,
    });
    const cancelReq = cancelAdapter.signCancel('987654321', 100_000_000);
    expect(decodeBody(cancelReq)).toEqual({
      action: { type: 'cancel', cancels: [{ a: 100_000_000, o: 987_654_321 }] },
      nonce: 1_700_000_000_007,
      signature: {
        r: '0x1639209ad298a8492a70e7ac472c91ec2bf9f1e6a16880e01ac3f48535cf1342',
        s: '0x3b4b960df0cccd139fcc00d12f7c9c39f12ab10ca8e6f68082fefa3ca2ce9028',
        v: 28,
      },
    });
    cancelAdapter.close();

    const cloidAdapter = adapterFor({
      isMainnet: true,
      nowMs: () => 1_700_000_000_008,
    });
    const cloidReq = cloidAdapter.signCancel(HL_CLOID_OTHER, 100_000_000);
    expect(decodeBody(cloidReq)).toEqual({
      action: { type: 'cancelByCloid', cancels: [{ asset: 100_000_000, cloid: HL_CLOID_OTHER }] },
      nonce: 1_700_000_000_008,
      signature: {
        r: '0x8dc38df9f01fe6924372e876b0bde61eff9dc619cc3a1a7f5a0cc67cbb286d2b',
        s: '0x55529e6bc481f446dee52c82446e30a43847db5b2f37c774d579e2e3a0f53845',
        v: 28,
      },
    });
    cloidAdapter.close();
  });

  it('stamps deterministic cloid matching Rust derive_cloid and supports Testnet alias', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({ chain: 'Testnet' });
    expect(adapter.origin).toBe('https://api.hyperliquid-testnet.xyz');
    const body = decodeBody(adapter.signOrder(baseOrder, baseSpec, 1));
    const orders = (body.action as { orders: Array<Record<string, unknown>> }).orders;
    expect(orders[0]?.c).toBe(EXPECTED_CLOID_ORDER_1);
    const sig = Signature.from(body.signature as { r: string; s: string; v: number });
    expect(sig.v === 27 || sig.v === 28).toBe(true);
    adapter.close();
  });

  it('produces distinct mainnet vs testnet signatures for the same action and nonce', () => {
    nativeAddon.mockReturnValue(undefined);
    const main = adapterFor({ isMainnet: true, deriveCloid: false });
    const test = adapterFor({ isMainnet: false, deriveCloid: false });
    const mainSig = decodeBody(main.signOrder(baseOrder, baseSpec, 1)).signature;
    const testSig = decodeBody(test.signOrder(baseOrder, baseSpec, 1)).signature;
    expect(mainSig).not.toEqual(testSig);

    // Recover using phantom agent source 'a' (mainnet) and 'b' (testnet).
    const connectionId = '0xa1898069764f13e306a3f912ccd5bf36f1e682bb7bb3e0582097526f79eac03a';
    expect(
      verifyTypedData(
        HL_L1_DOMAIN,
        HL_L1_TYPES,
        { source: 'a', connectionId },
        Signature.from(mainSig as { r: string; s: string; v: number }),
      ).toLowerCase(),
    ).toBe(HL_OWNER_LOWER);
    expect(
      verifyTypedData(
        HL_L1_DOMAIN,
        HL_L1_TYPES,
        { source: 'b', connectionId },
        Signature.from(testSig as { r: string; s: string; v: number }),
      ).toLowerCase(),
    ).toBe(HL_OWNER_LOWER);
    expect(
      TypedDataEncoder.hash(HL_L1_DOMAIN, HL_L1_TYPES, { source: 'a', connectionId }),
    ).not.toBe(TypedDataEncoder.hash(HL_L1_DOMAIN, HL_L1_TYPES, { source: 'b', connectionId }));
    main.close();
    test.close();
  });
});

describe('HyperliquidDirectAdapter native signer auto-discovery and lifecycle', () => {
  it('auto-discovers native HyperliquidSigner, passes a key copy, and closes owned signer once', () => {
    const mock = makeMockNativeSigner();
    let seenKey: Uint8Array | undefined;
    const HyperliquidSigner = jest.fn((key: Uint8Array) => {
      seenKey = key;
      return mock;
    });
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      HyperliquidSigner,
    } as never);

    const callerKey = new Uint8Array(HL_PRIV_KEY_BYTES);
    const adapter = new HyperliquidDirectAdapter({
      privateKey: callerKey,
      nowMs: () => NOW,
      isMainnet: false,
    });

    expect(HyperliquidSigner).toHaveBeenCalledTimes(1);
    expect(seenKey).toBeInstanceOf(Uint8Array);
    expect(seenKey).not.toBe(callerKey);
    // Internal copy was wiped immediately in constructor finally; caller buffer is untouched.
    expect(Array.from(seenKey!)).toEqual(Array(32).fill(0));
    expect(Buffer.from(callerKey).equals(HL_PRIV_KEY_BYTES)).toBe(true);

    const orderReq = adapter.signOrder(baseOrder, baseSpec, 1);
    expect(mock.signOrderAction).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'order', grouping: 'na' }),
      'Testnet',
      NOW,
      null,
      null,
    );
    expect(decodeBody(orderReq).nonce).toBe(NOW);

    adapter.parseOrder(response(restingReceipt(555)), baseOrder);
    adapter.signCancel('555');
    expect(mock.signCancelAction).toHaveBeenCalledWith(
      { type: 'cancel', cancels: [{ a: 100_000_000, o: 555 }] },
      'Testnet',
      NOW + 1,
      null,
      null,
    );

    adapter.signCancel(EXPECTED_CLOID_ORDER_1);
    expect(mock.signCancelByCloidAction).toHaveBeenCalledWith(
      { type: 'cancelByCloid', cancels: [{ asset: 100_000_000, cloid: EXPECTED_CLOID_ORDER_1 }] },
      'Testnet',
      NOW + 2,
      null,
      null,
    );

    adapter.close();
    adapter.close();
    expect(mock.close).toHaveBeenCalledTimes(1);
  });

  it('does not close a borrowed native signer', () => {
    const borrowed = makeMockNativeSigner();
    nativeAddon.mockReturnValue(undefined);
    const adapter = new HyperliquidDirectAdapter({
      signer: borrowed,
      nowMs: () => NOW,
    });
    adapter.signOrder(baseOrder, baseSpec, 1);
    adapter.close();
    adapter.close();
    expect(borrowed.close).not.toHaveBeenCalled();
  });

  it('forces JS ethers fallback when signer: false even if native addon is available', () => {
    const nativeSpy = jest.fn(() => makeMockNativeSigner());
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      HyperliquidSigner: nativeSpy,
    } as never);
    nativeAddon.mockClear();

    const adapter = adapterFor({ signer: false, deriveCloid: false });
    const req = adapter.signOrder(baseOrder, baseSpec, 1);
    expect(nativeAddon).not.toHaveBeenCalled();
    expect(nativeSpy).not.toHaveBeenCalled();
    expect(decodeBody(req).signature).toEqual({
      r: '0xb217daa13d3ca82e301008b04a7311adc7173d67f680f49850fa29390fb590f7',
      s: '0x6569e510ab27a228f85affafc902cfbfe43e30e2ce09ddf4192a693e8b5a9f3f',
      v: 27,
    });
    adapter.close();
  });

  it('cleans up partial native signer on invalid surface and fails closed on bad signatures', () => {
    const partialClose = jest.fn();
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      HyperliquidSigner: function () {
        return { address: 'bad', close: partialClose };
      },
    } as never);
    expect(() => adapterFor()).toThrow('Invalid Hyperliquid credentials or options');
    expect(partialClose).toHaveBeenCalledTimes(1);

    // Partial native signer missing close() still returns redacted constructor error.
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      HyperliquidSigner: function () {
        return { address: 'bad' };
      },
    } as never);
    expect(() => adapterFor()).toThrow('Invalid Hyperliquid credentials or options');

    const badSigs = [
      {
        connectionId: `0x${'11'.repeat(32)}`,
        digest: `0x${'22'.repeat(32)}`,
        r: `0x${'00'.repeat(32)}`,
        s: `0x${'01'.repeat(32)}`,
        v: 27,
      },
      {
        connectionId: `0x${'11'.repeat(32)}`,
        digest: `0x${'22'.repeat(32)}`,
        r: `0x${'01'.repeat(32)}`,
        // High-S (above n/2) violates EIP-2 low-S invariant.
        s: '0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a1',
        v: 27,
      },
      {
        connectionId: `0x${'11'.repeat(32)}`,
        digest: `0x${'22'.repeat(32)}`,
        r: `0x${'01'.repeat(32)}`,
        s: `0x${'01'.repeat(32)}`,
        v: 0,
      },
      {
        connectionId: 'not-hex',
        digest: `0x${'22'.repeat(32)}`,
        r: `0x${'01'.repeat(32)}`,
        s: `0x${'01'.repeat(32)}`,
        v: 27,
      },
    ];
    for (const bad of badSigs) {
      const signer = makeMockNativeSigner({ signOrderAction: jest.fn(() => bad) });
      const adapter = new HyperliquidDirectAdapter({ signer, nowMs: () => NOW });
      expect(() => adapter.signOrder(baseOrder, baseSpec, 1)).toThrow(
        'Hyperliquid order signing failed',
      );
      adapter.close();
    }
  });

  it('enforces idempotent close and mid-call close guards during signing and parsing', () => {
    nativeAddon.mockReturnValue(undefined);

    const hook: { close?: () => void } = {};
    const nowAdapter = new HyperliquidDirectAdapter({
      privateKey: HL_PRIV_KEY_HEX,
      nowMs: () => {
        hook.close?.();
        return NOW;
      },
    });
    expect(Object.keys(nowAdapter).sort()).toEqual(['origin', 'venue']);
    hook.close = () => nowAdapter.close();
    expect(() => nowAdapter.signOrder(baseOrder, baseSpec, 1)).toThrow(
      'Hyperliquid adapter closed',
    );
    expect(() => nowAdapter.signCancel(EXPECTED_CLOID_ORDER_1, 100_000_000)).toThrow(
      'Hyperliquid adapter closed',
    );
    expect(() => nowAdapter.parseOrder(response(restingReceipt(1)), baseOrder)).toThrow(
      'Hyperliquid adapter closed',
    );
    expect(() => nowAdapter.parseCancel(response(cancelSuccessReceipt()), '1')).toThrow(
      'Hyperliquid adapter closed',
    );
    nowAdapter.close();
    nowAdapter.close();

    // Mid-call close triggered by native signer during signOrderAction.
    const state: { adapter?: InstanceType<typeof HyperliquidDirectAdapter> } = {};
    const mock = makeMockNativeSigner({
      signOrderAction: jest.fn(() => {
        state.adapter?.close();
        return {
          connectionId: `0x${'11'.repeat(32)}`,
          digest: `0x${'22'.repeat(32)}`,
          r: '0xb217daa13d3ca82e301008b04a7311adc7173d67f680f49850fa29390fb590f7',
          s: '0x6569e510ab27a228f85affafc902cfbfe43e30e2ce09ddf4192a693e8b5a9f3f',
          v: 27,
        };
      }),
    });
    state.adapter = new HyperliquidDirectAdapter({ signer: mock, nowMs: () => NOW });
    expect(() => state.adapter!.signOrder(baseOrder, baseSpec, 1)).toThrow(
      'Hyperliquid adapter closed',
    );
    // Second cancel attempt also fails closed because adapter is now closed.
    expect(() => state.adapter!.signCancel(EXPECTED_CLOID_ORDER_1, 100_000_000)).toThrow(
      'Hyperliquid adapter closed',
    );
  });
});

describe('HyperliquidDirectAdapter nonce and adversarial boundary validation', () => {
  it('enforces strict nonce monotonicity and does not burn nonces on invalid inputs', () => {
    nativeAddon.mockReturnValue(undefined);
    const times = [1000, 1000, 999, 1005];
    let i = 0;
    const adapter = adapterFor({ nowMs: () => times[i++] ?? 1005 });

    expect(() => adapter.signOrder({ ...baseOrder, price: 0 }, baseSpec, 1)).toThrow(
      'Hyperliquid order signing failed',
    );
    expect(() => adapter.signCancel('not-an-id')).toThrow('Hyperliquid cancel signing failed');

    expect(decodeBody(adapter.signOrder(baseOrder, baseSpec, 1)).nonce).toBe(1000);
    expect(decodeBody(adapter.signOrder(baseOrder, baseSpec, 2)).nonce).toBe(1001);
    expect(decodeBody(adapter.signOrder(baseOrder, baseSpec, 3)).nonce).toBe(1002);
    expect(decodeBody(adapter.signOrder(baseOrder, baseSpec, 4)).nonce).toBe(1005);
    adapter.close();

    const maxAdapter = adapterFor({ nowMs: () => Number.MAX_SAFE_INTEGER });
    expect(decodeBody(maxAdapter.signCancel('1', 100_000_000)).nonce).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => maxAdapter.signCancel('1', 100_000_000)).toThrow(
      'Hyperliquid cancel signing failed',
    );
    maxAdapter.close();
  });

  it('rejects bad options, credentials, mismatched chain/isMainnet, and never leaks secrets', () => {
    nativeAddon.mockReturnValue(undefined);
    const badOptions: unknown[] = [
      null,
      undefined,
      [],
      {},
      { privateKey: HL_KEY_CANARY },
      { privateKey: `0x${'00'.repeat(32)}` },
      { privateKey: new Uint8Array(31) },
      { privateKey: new Uint8Array(new SharedArrayBuffer(32)) },
      { privateKey: HL_PRIV_KEY_HEX, isMainnet: true, chain: 'Testnet' },
      { privateKey: HL_PRIV_KEY_HEX, isMainnet: false, chain: 'Mainnet' },
      { privateKey: HL_PRIV_KEY_HEX, isMainnet: 'yes' },
      { privateKey: HL_PRIV_KEY_HEX, origin: 'http://api.hyperliquid.xyz' },
      { privateKey: HL_PRIV_KEY_HEX, origin: 'https://api.hyperliquid.xyz/exchange' },
      { privateKey: HL_PRIV_KEY_HEX, tif: 'Fok' },
      { privateKey: HL_PRIV_KEY_HEX, owner: '0x1234' },
      { privateKey: HL_PRIV_KEY_HEX, vaultAddress: '0x1234' },
      { privateKey: HL_PRIV_KEY_HEX, expiresAfterMs: 0 },
      { privateKey: HL_PRIV_KEY_HEX, expiresAfterMs: 1.5 },
      { privateKey: HL_PRIV_KEY_HEX, reduceOnly: 'true' },
      { privateKey: HL_PRIV_KEY_HEX, deriveCloid: 1 },
      { signer: makeMockNativeSigner({ isClosed: true }) },
    ];
    for (const opts of badOptions) {
      let message = '';
      try {
        new HyperliquidDirectAdapter(opts as HyperliquidDirectAdapterOptions);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe('Invalid Hyperliquid credentials or options');
      expect(message).not.toContain(HL_KEY_CANARY);
      expect(message).not.toContain(HL_PRIV_KEY_HEX.slice(2));
    }
  });

  it('rejects adversarial order, spec, and salt inputs', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    const badCalls: Array<[DirectOrder, MarketExecutionSpec, number]> = [
      [{ ...baseOrder, id: '' }, baseSpec, 1],
      [{ ...baseOrder, id: ' bad ' }, baseSpec, 1],
      [{ ...baseOrder, outcomeId: 'not-an-asset' }, baseSpec, 1],
      [{ ...baseOrder, outcomeId: '-1' }, baseSpec, 1],
      [{ ...baseOrder, side: 'hold' as never }, baseSpec, 1],
      [{ ...baseOrder, price: 0 }, baseSpec, 1],
      [{ ...baseOrder, price: 1.01 }, baseSpec, 1],
      [{ ...baseOrder, price: Number.NaN }, baseSpec, 1],
      [{ ...baseOrder, price: Number.POSITIVE_INFINITY }, baseSpec, 1],
      [{ ...baseOrder, price: 0.123456 }, { ...baseSpec, tickSize: '0.000001' }, 1],
      [{ ...baseOrder, price: 0.455 }, baseSpec, 1],
      [{ ...baseOrder, size: 0 }, baseSpec, 1],
      [{ ...baseOrder, size: 0.5 }, baseSpec, 1],
      [{ ...baseOrder, size: Number.MAX_VALUE }, baseSpec, 1],
      [baseOrder, { ...baseSpec, venue: 'other' }, 1],
      [baseOrder, { ...baseSpec, extra: { asset: 999 } }, 1],
      [baseOrder, { ...baseSpec, extra: { assetId: '999' } }, 1],
      [baseOrder, baseSpec, -1],
      [baseOrder, baseSpec, 1.5],
    ];
    for (const [o, s, salt] of badCalls) {
      expect(() => adapter.signOrder(o, s, salt)).toThrow('Hyperliquid order signing failed');
    }
    adapter.close();
  });
});

describe('HyperliquidDirectAdapter strict fail-closed receipt parsing', () => {
  it('parses resting, filled, granular fills, and definitive rejections', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    const resting = adapter.parseOrder(
      response(restingReceipt(987654321, `0x${EXPECTED_CLOID_ORDER_1.slice(2).toUpperCase()}`)),
      baseOrder,
    );
    expect(resting).toEqual({ accepted: true, venueOrderId: '987654321' });
    // Cached oid -> asset allows cancel without explicit asset.
    expect(decodeBody(adapter.signCancel('987654321')).action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 987654321 }],
    });

    const filled = adapter.parseOrder(
      response(filledReceipt(987654322, '10', '0.44', { cloid: EXPECTED_CLOID_ORDER_1, tid: 77 })),
      baseOrder,
    );
    expect(filled).toEqual({
      accepted: true,
      venueOrderId: '987654322',
      fills: [{ fillId: '77', size: 10, price: 0.44 }],
    });

    const granular = adapter.parseOrder(
      response(
        filledReceipt(987654323, '10', '0.44', {
          fills: [
            { tid: 'f1', sz: '4', px: '0.43' },
            { tid: 'f2', sz: '6', px: '0.44666667' },
          ],
        }),
      ),
      baseOrder,
    );
    expect(granular).toEqual({
      accepted: true,
      venueOrderId: '987654323',
      fills: [
        { fillId: 'f1', size: 4, price: 0.43 },
        { fillId: 'f2', size: 6, price: 0.44666667 },
      ],
    });

    expect(adapter.parseOrder(response({ status: 'err', response: 'Invalid nonce' }))).toEqual({
      accepted: false,
    });
    expect(
      adapter.parseOrder(
        response({
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [{ error: 'Insufficient balance', cloid: EXPECTED_CLOID_ORDER_1 }],
            },
          },
        }),
        baseOrder,
      ),
    ).toEqual({ accepted: false });

    adapter.close();
  });

  it('rejects missing avgPx, cloid mismatch on rejected/resting/filled, contradictory rows, duplicate fills, and sparse arrays', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    const sparseStatuses: unknown[] = [];
    sparseStatuses.length = 1;
    const sparseFills: unknown[] = [];
    sparseFills.length = 1;

    const badReceipts: Array<{ value: unknown; status?: number; order?: DirectOrder }> = [
      { value: 'not-json', status: 200 },
      { value: null, status: 200 },
      { value: restingReceipt(1), status: 500 },
      { value: { status: 'err', response: 'Request timed out' }, order: baseOrder },
      { value: { status: 'err', response: '' }, order: baseOrder },
      { value: { status: 'err', response: 'Invalid', cloid: HL_CLOID_OTHER }, order: baseOrder },
      { value: { status: 'err', response: 'Invalid', oid: 123 }, order: baseOrder },
      {
        value: {
          status: 'ok',
          response: {
            type: 'order',
            data: { statuses: [{ error: 'Rejected', cloid: HL_CLOID_OTHER }] },
          },
        },
        order: baseOrder,
      },
      {
        value: {
          status: 'ok',
          response: { type: 'order', data: { statuses: [{ error: 'Rejected', oid: 123 }] } },
        },
        order: baseOrder,
      },
      {
        value: {
          status: 'ok',
          response: { type: 'order', data: { statuses: [{ error: 'connection reset' }] } },
        },
        order: baseOrder,
      },
      // Missing or zero avgPx must never fabricate fill price from limit price.
      {
        value: {
          status: 'ok',
          response: { type: 'order', data: { statuses: [{ filled: { oid: 10, totalSz: '10' } }] } },
        },
        order: baseOrder,
      },
      { value: filledReceipt(10, '10', '0'), order: baseOrder },
      // Overfill and worse-than-limit avgPx.
      { value: filledReceipt(10, '11', '0.44'), order: baseOrder },
      { value: filledReceipt(10, '10', '0.46'), order: baseOrder },
      // Cloid mismatch on resting and filled paths.
      { value: restingReceipt(10, HL_CLOID_OTHER), order: baseOrder },
      { value: filledReceipt(10, '10', '0.44', { cloid: HL_CLOID_OTHER }), order: baseOrder },
      // data.cloid disagrees with resting.cloid even without order context.
      {
        value: {
          status: 'ok',
          response: {
            type: 'order',
            data: {
              cloid: EXPECTED_CLOID_ORDER_1,
              statuses: [{ resting: { oid: 10, cloid: HL_CLOID_OTHER } }],
            },
          },
        },
      },
      // Contradictory resting + filled / resting + error / filled + error.
      {
        value: {
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [
                { resting: { oid: 10 }, filled: { oid: 10, totalSz: '10', avgPx: '0.44' } },
              ],
            },
          },
        },
        order: baseOrder,
      },
      {
        value: {
          status: 'ok',
          response: {
            type: 'order',
            data: { statuses: [{ resting: { oid: 10 }, error: 'bad' }] },
          },
        },
        order: baseOrder,
      },
      {
        value: {
          status: 'ok',
          response: {
            type: 'order',
            data: {
              statuses: [{ filled: { oid: 10, totalSz: '10', avgPx: '0.44' }, error: 'bad' }],
            },
          },
        },
        order: baseOrder,
      },
      // Duplicate fill IDs and sum mismatch and sparse fills array.
      {
        value: filledReceipt(10, '10', '0.44', {
          fills: [
            { tid: 'dup', sz: '4', px: '0.44' },
            { tid: 'dup', sz: '6', px: '0.44' },
          ],
        }),
        order: baseOrder,
      },
      {
        value: filledReceipt(10, '10', '0.44', {
          fills: [{ tid: 'a', sz: '9', px: '0.44' }],
        }),
        order: baseOrder,
      },
      {
        value: filledReceipt(10, '10', '0.44', {
          fills: [{ tid: 'a', fillId: 'b', sz: '10', px: '0.44' }],
        }),
        order: baseOrder,
      },
      {
        value: filledReceipt(10, '10', '0.44', { fills: sparseFills }),
        order: baseOrder,
      },
      // Sparse statuses, multiple statuses, wrong response.type.
      {
        value: { status: 'ok', response: { type: 'order', data: { statuses: sparseStatuses } } },
        order: baseOrder,
      },
      {
        value: {
          status: 'ok',
          response: {
            type: 'order',
            data: { statuses: [{ resting: { oid: 1 } }, { resting: { oid: 2 } }] },
          },
        },
        order: baseOrder,
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', data: { statuses: [{ resting: { oid: 1 } }] } },
        },
        order: baseOrder,
      },
      // Refusal flag on accepted envelope/resting.
      {
        value: {
          status: 'ok',
          error: 'nope',
          response: { type: 'order', data: { statuses: [{ resting: { oid: 1 } }] } },
        },
        order: baseOrder,
      },
      {
        value: {
          status: 'ok',
          response: {
            type: 'order',
            data: { statuses: [{ resting: { oid: 1, err: 'nope' } }] },
          },
        },
        order: baseOrder,
      },
    ];

    for (const bad of badReceipts) {
      expect(() => adapter.parseOrder(response(bad.value, bad.status ?? 200), bad.order)).toThrow(
        'Invalid venue response',
      );
    }

    // Unexpected cloid when deriveCloid is false must also fail closed.
    const noCloidAdapter = adapterFor({ deriveCloid: false });
    expect(() =>
      noCloidAdapter.parseOrder(response(restingReceipt(10, EXPECTED_CLOID_ORDER_1)), baseOrder),
    ).toThrow('Invalid venue response');
    noCloidAdapter.close();
    adapter.close();
  });

  it('parses cancel receipts strictly and correlates oid/cloid pass-through', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    expect(adapter.parseCancel(response(cancelSuccessReceipt()), '987654321')).toBe(true);
    expect(
      adapter.parseCancel(
        response({
          status: 'ok',
          response: {
            type: 'cancel',
            data: { statuses: [{ error: 'Order already canceled' }] },
          },
        }),
        '987654321',
      ),
    ).toBe(false);
    expect(
      adapter.parseCancel(
        response({ status: 'err', response: 'Invalid signature' }),
        EXPECTED_CLOID_ORDER_1,
      ),
    ).toBe(false);

    const sparseStatuses: unknown[] = [];
    sparseStatuses.length = 1;
    const badCancels: Array<{ value: unknown; status?: number; id?: string }> = [
      { value: cancelSuccessReceipt(), status: 503, id: '1' },
      { value: 'bad-json', id: '1' },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', data: { statuses: [{ error: 'network error' }] } },
        },
        id: '1',
      },
      { value: { status: 'err', response: 'Request timed out' }, id: '1' },
      {
        value: {
          status: 'ok',
          response: { type: 'order', data: { statuses: ['success'] } },
        },
        id: '1',
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', data: { oid: 999, statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', data: { cloid: HL_CLOID_OTHER, statuses: ['success'] } },
        },
        id: EXPECTED_CLOID_ORDER_1,
      },
      {
        value: { status: 'ok', response: { type: 'cancel', data: { statuses: sparseStatuses } } },
        id: '1',
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', data: { statuses: ['success', 'success'] } },
        },
        id: '1',
      },
    ];
    for (const bad of badCancels) {
      expect(() => adapter.parseCancel(response(bad.value, bad.status ?? 200), bad.id)).toThrow(
        'Invalid venue response',
      );
    }

    // Uncached cancel without explicit asset fails closed.
    expect(() => adapter.signCancel('999999')).toThrow('Hyperliquid cancel signing failed');
    adapter.close();
  });
});

describe('HyperliquidDirectAdapter R1 execution-safety regressions', () => {
  it('reconciles weighted fill price against avgPx in exact scaled decimal math', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    // 10 units at avgPx=0.44 vs fills totaling 10 at 0.30 MUST fail closed.
    expect(() =>
      adapter.parseOrder(
        response(
          filledReceipt(101, '10', '0.44', {
            fills: [{ tid: 'f1', sz: '10', px: '0.30' }],
          }),
        ),
        baseOrder,
      ),
    ).toThrow('Invalid venue response');

    // Multi-fill weighted average (4*0.40 + 6*0.44) / 10 = 0.424 != 0.44.
    expect(() =>
      adapter.parseOrder(
        response(
          filledReceipt(102, '10', '0.44', {
            fills: [
              { tid: 'f1', sz: '4', px: '0.40' },
              { tid: 'f2', sz: '6', px: '0.44' },
            ],
          }),
        ),
        baseOrder,
      ),
    ).toThrow('Invalid venue response');

    // 2e-8 price discrepancy exceeds 1e-8 wire rounding tolerance.
    expect(() =>
      adapter.parseOrder(
        response(
          filledReceipt(103, '10', '0.44', {
            fills: [{ tid: 'f1', sz: '10', px: '0.43999998' }],
          }),
        ),
        baseOrder,
      ),
    ).toThrow('Invalid venue response');

    // Exact 1e-8 wire rounding tolerance passes cleanly.
    expect(
      adapter.parseOrder(
        response(
          filledReceipt(104, '10', '0.44', {
            fills: [{ tid: 'f1', sz: '10', px: '0.43999999' }],
          }),
        ),
        baseOrder,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '104',
      fills: [{ fillId: 'f1', size: 10, price: 0.43999999 }],
    });

    // Tiny fill at exact 1e-8 rounding boundary passes cleanly.
    expect(
      adapter.parseOrder(
        response(
          filledReceipt(105, '0.00000001', '0.44', {
            fills: [{ tid: 'f-tiny', sz: '0.00000001', px: '0.44000001' }],
          }),
        ),
        baseOrder,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '105',
      fills: [{ fillId: 'f-tiny', size: 1e-8, price: 0.44000001 }],
    });

    adapter.close();
  });

  it('fails closed on ambiguous or unrecognized error strings instead of returning rejection', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    const ambiguousErrors = [
      'Execution status unknown',
      'unknown',
      'uncertain',
      'pending',
      'retry',
      'internal',
      'Internal server error',
      'Duplicate nonce',
      'Duplicate cloid',
      'Insufficient balance, please retry',
      'Order rejected; execution status unknown',
      'Rejected',
    ];

    for (const msg of ambiguousErrors) {
      expect(() => adapter.parseOrder(response({ status: 'err', response: msg }))).toThrow(
        'Invalid venue response',
      );
      expect(() =>
        adapter.parseOrder(
          response({
            status: 'ok',
            response: { type: 'order', data: { statuses: [{ error: msg }] } },
          }),
        ),
      ).toThrow('Invalid venue response');
      expect(() => adapter.parseCancel(response({ status: 'err', response: msg }), '123')).toThrow(
        'Invalid venue response',
      );
      expect(() =>
        adapter.parseCancel(
          response({
            status: 'ok',
            response: { type: 'cancel', data: { statuses: [{ error: msg }] } },
          }),
          '123',
        ),
      ).toThrow('Invalid venue response');
    }

    // Known definitive non-executed venue rejections still return accepted: false.
    const definitiveOrderErrors = [
      'Invalid nonce',
      'Invalid signature',
      'Insufficient balance',
      'Insufficient margin',
      'Post only order would have immediately matched, bbo was 0.44@0.45. asset=100000000',
      'Order could not immediately match against any resting orders.',
      'Order must have minimum value of $10. asset=100000000',
    ];
    for (const msg of definitiveOrderErrors) {
      expect(adapter.parseOrder(response({ status: 'err', response: msg }))).toEqual({
        accepted: false,
      });
      expect(
        adapter.parseOrder(
          response({
            status: 'ok',
            response: { type: 'order', data: { statuses: [{ error: msg }] } },
          }),
        ),
      ).toEqual({ accepted: false });
    }

    adapter.close();
  });

  it('rejects contradictory execution evidence outside the statuses row', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    // Always pair with an allowlisted definitive rejection so the test verifies the
    // outer execution-evidence checks rather than the error-string allowlist.
    const rejectionRow = { error: 'Insufficient balance' };
    const contradictoryReceipts: unknown[] = [
      { status: 'err', response: 'Invalid nonce', orderId: '123' },
      { status: 'err', response: 'Invalid nonce', totalSz: '10' },
      { status: 'err', response: 'Invalid nonce', avgPx: '0.44' },
      { status: 'err', response: 'Invalid nonce', tid: 't1' },
      { status: 'err', response: 'Invalid nonce', success: true },
      {
        status: 'ok',
        resting: { oid: 123 },
        response: { type: 'order', data: { statuses: [rejectionRow] } },
      },
      {
        status: 'ok',
        filled: { oid: 123, totalSz: '10', avgPx: '0.44' },
        response: { type: 'order', data: { statuses: [rejectionRow] } },
      },
      {
        status: 'ok',
        fills: [{ tid: 'f1', sz: '10', px: '0.44' }],
        response: { type: 'order', data: { statuses: [rejectionRow] } },
      },
      {
        status: 'ok',
        oid: 123,
        response: { type: 'order', data: { statuses: [rejectionRow] } },
      },
      {
        status: 'ok',
        success: true,
        response: { type: 'order', data: { statuses: [rejectionRow] } },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          resting: { oid: 123 },
          data: { statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          filled: { oid: 123, totalSz: '10', avgPx: '0.44' },
          data: { statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          oid: 123,
          data: { statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          success: true,
          data: { statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { resting: { oid: 123 }, statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { filled: { oid: 123, totalSz: '10', avgPx: '0.44' }, statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { oid: 123, statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { orderId: '123', statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { fills: [{ tid: 'f1', sz: '10', px: '0.44' }], statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { success: true, statuses: [rejectionRow] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { statuses: [{ ...rejectionRow, orderId: '123' }] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'order',
          data: { statuses: [{ ...rejectionRow, success: true }] },
        },
      },
    ];

    for (const receipt of contradictoryReceipts) {
      expect(() => adapter.parseOrder(response(receipt), baseOrder)).toThrow(
        'Invalid venue response',
      );
    }

    // Also reject execution evidence on cancel error responses.
    expect(() =>
      adapter.parseCancel(
        response({
          status: 'ok',
          response: {
            type: 'cancel',
            data: {
              fills: [{ tid: 'f1', sz: '10', px: '0.44' }],
              statuses: [{ error: 'Order already canceled' }],
            },
          },
        }),
        '123',
      ),
    ).toThrow('Invalid venue response');

    adapter.close();
  });

  it('validates echoed cancel identifiers across body, response, data, and row levels', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    const mismatchedCancels: Array<{ value: unknown; id?: string }> = [
      {
        value: {
          status: 'ok',
          oid: 999,
          response: { type: 'cancel', data: { statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          orderId: '999',
          response: { type: 'cancel', data: { statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          cloid: HL_CLOID_OTHER,
          response: { type: 'cancel', data: { statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', oid: 999, data: { statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', orderId: '999', data: { statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', data: { orderId: '999', statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          cloid: HL_CLOID_OTHER,
          response: { type: 'cancel', data: { statuses: ['success'] } },
        },
        id: EXPECTED_CLOID_ORDER_1,
      },
      {
        value: {
          status: 'ok',
          response: { type: 'cancel', cloid: HL_CLOID_OTHER, data: { statuses: ['success'] } },
        },
        id: EXPECTED_CLOID_ORDER_1,
      },
      {
        value: {
          status: 'ok',
          oid: 123,
          response: { type: 'cancel', data: { statuses: ['success'] } },
        },
        id: EXPECTED_CLOID_ORDER_1,
      },
      // Cross-level mismatch even when caller omits venueOrderId.
      {
        value: {
          status: 'ok',
          oid: 999,
          response: { type: 'cancel', data: { oid: 123, statuses: ['success'] } },
        },
      },
      // Duplicate statuses at outer level.
      {
        value: {
          status: 'ok',
          statuses: ['success'],
          response: { type: 'cancel', data: { statuses: ['success'] } },
        },
        id: '123',
      },
      {
        value: {
          status: 'ok',
          response: {
            type: 'cancel',
            statuses: ['success'],
            data: { statuses: ['success'] },
          },
        },
        id: '123',
      },
      // Row-level orderId mismatch on definitive cancel error.
      {
        value: {
          status: 'ok',
          response: {
            type: 'cancel',
            data: { statuses: [{ error: 'Order already canceled', orderId: '999' }] },
          },
        },
        id: '123',
      },
    ];

    for (const bad of mismatchedCancels) {
      expect(() => adapter.parseCancel(response(bad.value), bad.id)).toThrow(
        'Invalid venue response',
      );
    }

    // Consistent echoed identifiers across all envelope levels succeed.
    expect(
      adapter.parseCancel(
        response({
          status: 'ok',
          oid: 123,
          response: {
            type: 'cancel',
            orderId: '123',
            data: { oid: '123', statuses: ['success'] },
          },
        }),
        '123',
      ),
    ).toBe(true);
    expect(
      adapter.parseCancel(
        response({
          status: 'ok',
          cloid: EXPECTED_CLOID_ORDER_1.toUpperCase().replace('0X', '0x'),
          response: {
            type: 'cancel',
            cloid: EXPECTED_CLOID_ORDER_1,
            data: { cloid: EXPECTED_CLOID_ORDER_1, statuses: ['success'] },
          },
        }),
        EXPECTED_CLOID_ORDER_1,
      ),
    ).toBe(true);

    adapter.close();
  });

  it('never evicts live resting order mappings on filled/pending churn and removes them on confirmed cancel', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    // Place a live resting order (oid=1, cloid=EXPECTED_CLOID_ORDER_1).
    adapter.signOrder(baseOrder, baseSpec, 1);
    expect(
      adapter.parseOrder(response(restingReceipt(1, EXPECTED_CLOID_ORDER_1)), baseOrder),
    ).toEqual({ accepted: true, venueOrderId: '1' });

    // Flood with 4,100 signed + fully filled terminal orders (> 4,096 LRU cache limit).
    let sampleFilledOid = '';
    for (let i = 0; i < 4_100; i++) {
      const order: DirectOrder = { ...baseOrder, id: `filled-${i}` };
      const signed = decodeBody(adapter.signOrder(order, baseSpec, 1));
      const cloid = ((signed.action as { orders: Array<{ c: string }> }).orders[0] as { c: string })
        .c;
      const oid = 10_000 + i;
      if (i === 0) sampleFilledOid = String(oid);
      const parsed = adapter.parseOrder(
        response(filledReceipt(oid, '10', '0.44', { cloid })),
        order,
      );
      expect(parsed.accepted).toBe(true);
    }

    // Live resting order mapping survives terminal/pending churn for both oid and cloid.
    expect(decodeBody(adapter.signCancel('1')).action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 1 }],
    });
    expect(decodeBody(adapter.signCancel(EXPECTED_CLOID_ORDER_1)).action).toEqual({
      type: 'cancelByCloid',
      cancels: [{ asset: 100_000_000, cloid: EXPECTED_CLOID_ORDER_1 }],
    });

    // Fully filled terminal orders are NOT inserted into the resting cancel map.
    expect(() => adapter.signCancel(sampleFilledOid)).toThrow('Hyperliquid cancel signing failed');

    // Non-confirmed cancel (definitive reject or ambiguous throw) keeps the live mapping.
    expect(adapter.parseCancel(response({ status: 'err', response: 'Invalid nonce' }), '1')).toBe(
      false,
    );
    expect(() =>
      adapter.parseCancel(response({ status: 'err', response: 'Execution status unknown' }), '1'),
    ).toThrow('Invalid venue response');
    expect(decodeBody(adapter.signCancel('1')).action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 1 }],
    });

    // Confirmed cancellation removes BOTH oid and cloid mappings.
    expect(adapter.parseCancel(response(cancelSuccessReceipt()), '1')).toBe(true);
    expect(() => adapter.signCancel('1')).toThrow('Hyperliquid cancel signing failed');
    expect(() => adapter.signCancel(EXPECTED_CLOID_ORDER_1)).toThrow(
      'Hyperliquid cancel signing failed',
    );

    adapter.close();

    // IOC partial fills are terminal and never enter the cancel map.
    const iocAdapter = adapterFor({ tif: 'Ioc' });
    const iocOrder: DirectOrder = { ...baseOrder, id: 'ioc-partial-1' };
    const iocSigned = decodeBody(iocAdapter.signOrder(iocOrder, baseSpec, 1));
    const iocCloid = (
      (iocSigned.action as { orders: Array<{ c: string }> }).orders[0] as { c: string }
    ).c;
    expect(
      iocAdapter.parseOrder(
        response(filledReceipt(777, '5', '0.44', { cloid: iocCloid })),
        iocOrder,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '777',
      fills: [{ fillId: '777', size: 5, price: 0.44 }],
    });
    expect(() => iocAdapter.signCancel('777')).toThrow('Hyperliquid cancel signing failed');
    expect(() => iocAdapter.signCancel(iocCloid)).toThrow('Hyperliquid cancel signing failed');
    iocAdapter.close();
  });

  it('keeps both oid and cloid live for partial GTC fills past 4,096 fallback orders', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({ tif: 'Gtc' });

    const partialOrder: DirectOrder = { ...baseOrder, id: 'gtc-partial-live-1' };
    const signed = decodeBody(adapter.signOrder(partialOrder, baseSpec, 1));
    const partialCloid = (
      (signed.action as { orders: Array<{ c: string }> }).orders[0] as { c: string }
    ).c;

    // Partial fill on GTC leaves a live resting remainder on the book.
    expect(
      adapter.parseOrder(
        response(filledReceipt(501, '4', '0.44', { cloid: partialCloid })),
        partialOrder,
      ),
    ).toEqual({
      accepted: true,
      venueOrderId: '501',
      fills: [{ fillId: '501', size: 4, price: 0.44 }],
    });

    // Churn > 4,096 fallback oid entries via signCancel with explicitAsset and pending orders.
    for (let i = 0; i < 4_100; i++) {
      const churnOid = String(20_000 + i);
      adapter.signCancel(churnOid, 100_000_000);
      const pendingOrder: DirectOrder = { ...baseOrder, id: `pending-churn-${i}` };
      adapter.signOrder(pendingOrder, baseSpec, 1);
    }

    // Both oid and cloid remain live and cancellable without explicitAsset.
    expect(decodeBody(adapter.signCancel('501')).action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 501 }],
    });
    expect(decodeBody(adapter.signCancel(partialCloid)).action).toEqual({
      type: 'cancelByCloid',
      cancels: [{ asset: 100_000_000, cloid: partialCloid }],
    });

    // Confirmed cancel by cloid removes BOTH cloid and oid from the resting map.
    expect(adapter.parseCancel(response(cancelSuccessReceipt()), partialCloid)).toBe(true);
    expect(() => adapter.signCancel('501')).toThrow('Hyperliquid cancel signing failed');
    expect(() => adapter.signCancel(partialCloid)).toThrow('Hyperliquid cancel signing failed');

    // A second partial GTC fill is removed cleanly once fully filled (terminal).
    const settledOrder: DirectOrder = { ...baseOrder, id: 'gtc-partial-then-full' };
    const settledSigned = decodeBody(adapter.signOrder(settledOrder, baseSpec, 1));
    const settledCloid = (
      (settledSigned.action as { orders: Array<{ c: string }> }).orders[0] as { c: string }
    ).c;
    expect(
      adapter.parseOrder(
        response(filledReceipt(502, '3', '0.44', { cloid: settledCloid })),
        settledOrder,
      ).accepted,
    ).toBe(true);
    expect(decodeBody(adapter.signCancel(settledCloid)).action).toEqual({
      type: 'cancelByCloid',
      cancels: [{ asset: 100_000_000, cloid: settledCloid }],
    });
    expect(
      adapter.parseOrder(
        response(filledReceipt(502, '10', '0.44', { cloid: settledCloid })),
        settledOrder,
      ).accepted,
    ).toBe(true);
    expect(() => adapter.signCancel('502')).toThrow('Hyperliquid cancel signing failed');
    expect(() => adapter.signCancel(settledCloid)).toThrow('Hyperliquid cancel signing failed');

    adapter.close();
  });

  it('rejects conflicting (oid, cloid) cancel receipts fail-closed without mutating cache', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();

    const orderA: DirectOrder = { ...baseOrder, id: 'cancel-conflict-a' };
    const orderB: DirectOrder = { ...baseOrder, id: 'cancel-conflict-b' };
    const cloidA = (
      (
        decodeBody(adapter.signOrder(orderA, baseSpec, 1)).action as {
          orders: Array<{ c: string }>;
        }
      ).orders[0] as { c: string }
    ).c;
    const cloidB = (
      (
        decodeBody(adapter.signOrder(orderB, baseSpec, 1)).action as {
          orders: Array<{ c: string }>;
        }
      ).orders[0] as { c: string }
    ).c;

    expect(adapter.parseOrder(response(restingReceipt(801, cloidA)), orderA)).toEqual({
      accepted: true,
      venueOrderId: '801',
    });
    expect(adapter.parseOrder(response(restingReceipt(802, cloidB)), orderB)).toEqual({
      accepted: true,
      venueOrderId: '802',
    });

    const conflictingReceipts: unknown[] = [
      // oid of A with cloid of B on success receipt (across envelope levels and same level).
      {
        status: 'ok',
        oid: 801,
        response: {
          type: 'cancel',
          data: { cloid: cloidB, statuses: ['success'] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'cancel',
          data: { oid: '801', cloid: cloidB, statuses: ['success'] },
        },
      },
      // oid of A with unknown cloid, and unknown oid with cloid of B.
      {
        status: 'ok',
        response: {
          type: 'cancel',
          data: { oid: 801, cloid: HL_CLOID_OTHER, statuses: ['success'] },
        },
      },
      {
        status: 'ok',
        response: {
          type: 'cancel',
          data: { oid: 999999, cloid: cloidB, statuses: ['success'] },
        },
      },
      // Conflicting pair on definitive error paths must also fail closed.
      {
        status: 'ok',
        oid: 801,
        response: {
          type: 'cancel',
          data: { cloid: cloidB, statuses: [{ error: 'Order already canceled' }] },
        },
      },
      {
        status: 'err',
        response: 'Invalid nonce',
        oid: 801,
        cloid: cloidB,
      },
    ];

    for (const bad of conflictingReceipts) {
      expect(() => adapter.parseCancel(response(bad))).toThrow('Invalid venue response');
    }

    // Both orders A and B remain completely intact in the cache.
    expect(decodeBody(adapter.signCancel('801')).action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 801 }],
    });
    expect(decodeBody(adapter.signCancel(cloidA)).action).toEqual({
      type: 'cancelByCloid',
      cancels: [{ asset: 100_000_000, cloid: cloidA }],
    });
    expect(decodeBody(adapter.signCancel('802')).action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 802 }],
    });
    expect(decodeBody(adapter.signCancel(cloidB)).action).toEqual({
      type: 'cancelByCloid',
      cancels: [{ asset: 100_000_000, cloid: cloidB }],
    });

    // Resting oid A paired with an unrelated pending cloid fails closed without deleting either.
    const pendingOrder: DirectOrder = { ...baseOrder, id: 'cancel-conflict-pending' };
    const pendingCloid = (
      (
        decodeBody(adapter.signOrder(pendingOrder, baseSpec, 1)).action as {
          orders: Array<{ c: string }>;
        }
      ).orders[0] as { c: string }
    ).c;
    expect(() =>
      adapter.parseCancel(
        response({
          status: 'ok',
          response: {
            type: 'cancel',
            data: { oid: 801, cloid: pendingCloid, statuses: ['success'] },
          },
        }),
      ),
    ).toThrow('Invalid venue response');
    expect(decodeBody(adapter.signCancel(pendingCloid)).action).toEqual({
      type: 'cancelByCloid',
      cancels: [{ asset: 100_000_000, cloid: pendingCloid }],
    });

    // Consistent (oid, cloid) pair for order A succeeds when venueOrderId is omitted.
    expect(
      adapter.parseCancel(
        response({
          status: 'ok',
          response: {
            type: 'cancel',
            data: { oid: 801, cloid: cloidA, statuses: ['success'] },
          },
        }),
      ),
    ).toBe(true);
    expect(() => adapter.signCancel('801')).toThrow('Hyperliquid cancel signing failed');
    expect(() => adapter.signCancel(cloidA)).toThrow('Hyperliquid cancel signing failed');

    // Order B is still live.
    expect(decodeBody(adapter.signCancel('802')).action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 802 }],
    });
    adapter.close();
  });
});

it('integrates end-to-end with DirectSession for place, fill, reject, unknown, and cancel', async () => {
  nativeAddon.mockReturnValue(undefined);
  const dir = mkdtempSync(join(tmpdir(), 'hl-direct-session-'));
  const adapter = adapterFor() satisfies VenueDirectAdapter;
  const specKeys = generateKeyPairSync('ed25519');
  const specBody: MarketExecutionSpec = {
    version: 1,
    venue: 'hyperliquid',
    marketId: baseOrder.marketId,
    outcomeId: baseOrder.outcomeId,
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
  const canonical = JSON.stringify(specBody, (_, v: unknown) => {
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  const sig = sign(
    null,
    Buffer.from(`predictefy.direct.market-spec.v1\n${canonical}`),
    specKeys.privateKey,
  ).toString('base64url');
  const signedSpec = { payload: specBody, kid: 'k1', alg: 'Ed25519' as const, sig };

  const replies: Array<{ status: number; body: Buffer }> = [
    response(restingReceipt(987654321, EXPECTED_CLOID_ORDER_1)),
    response(cancelSuccessReceipt()),
    response(filledReceipt(987654322, '10', '0.43')),
    response({ status: 'err', response: 'Insufficient margin' }),
    response({
      status: 'ok',
      response: {
        type: 'order',
        data: { statuses: [{ filled: { oid: 987654323, totalSz: '10' } }] },
      },
    }), // missing avgPx -> unknown outcome
    response({
      status: 'ok',
      response: {
        type: 'order',
        data: { statuses: [{ error: 'Execution status unknown' }] },
      },
    }), // unrecognized error -> unknown outcome (WAL retained)
  ];
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const transport: VenueTransport = {
    async request(req) {
      requests.push({ path: req.path, body: decodeBody(req) });
      return replies.shift()!;
    },
    async warmup() {},
    close() {},
  };

  const leaseClient = new DirectLeaseClient({
    baseUrl: 'https://exec.example.test',
    wallNow: () => NOW,
    monotonicNow: () => 0,
    fetchFn: async () =>
      Response.json(
        {
          success: true,
          data: {
            leaseId: 'lease-hl-1',
            leaseTag: 1,
            epoch: 1,
            expiresAt: new Date(NOW + 60_000).toISOString(),
            serverNowMs: NOW,
          },
        },
        { status: 201 },
      ),
  });
  const engine = new DirectEngine({ leaseClient, accountId: HL_OWNER_LOWER });
  await engine.acquire({
    venue: adapter.venue,
    ttlSec: 60,
    exposureSlice: 100,
    filledSlice: 100,
    idempotencyKey: 'lease-hl-1',
  });
  const wal = new DirectWal(join(dir, 'orders'));
  const pool = new WarmVenuePool({ transport, allowedOrigins: [adapter.origin] });
  const drops: unknown[] = [];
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
      enqueue(copy) {
        drops.push(copy);
      },
    },
    killSwitch: () => ({
      halts: [],
      breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
    }),
    nowMs: () => NOW,
  });

  try {
    // 1. Place resting order + cancel via DirectSession (orderId pass-through).
    const placed = await session.placeOrder(baseOrder);
    expect(placed).toEqual({ accepted: true, venueOrderId: '987654321' });
    expect(await session.cancelOrder('987654321')).toBe(true);
    expect(requests[1]?.body.action).toEqual({
      type: 'cancel',
      cancels: [{ a: 100_000_000, o: 987654321 }],
    });

    // 2. Filled order records venue avgPx (0.43), never limit price (0.45).
    const filled = await session.placeOrder({ ...baseOrder, id: 'order-key-2' });
    expect(filled).toEqual({
      accepted: true,
      venueOrderId: '987654322',
      fills: [{ fillId: '987654322', size: 10, price: 0.43 }],
    });

    // 3. Definitively rejected order releases WAL reservation.
    const rejected = await session.placeOrder({ ...baseOrder, id: 'order-key-3' });
    expect(rejected).toEqual({ accepted: false });
    expect(wal.hasReservation('lease-hl-1', 'order-key-3')).toBe(false);

    // 4. Filled receipt missing avgPx fails closed as unknown outcome (reservation retained).
    await expect(session.placeOrder({ ...baseOrder, id: 'order-key-4' })).rejects.toThrow(
      'Venue outcome unknown',
    );
    expect(wal.hasReservation('lease-hl-1', 'order-key-4')).toBe(true);

    // 5. Unrecognized error string fails closed as unknown outcome (reservation retained).
    await expect(session.placeOrder({ ...baseOrder, id: 'order-key-5' })).rejects.toThrow(
      'Venue outcome unknown',
    );
    expect(wal.hasReservation('lease-hl-1', 'order-key-5')).toBe(true);
  } finally {
    session.close();
    adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
