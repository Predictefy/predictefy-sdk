// direct-sxbet-adapter.test.ts - Wave 3 zero-hop SxbetDirectAdapter tests (EIP-712, native/fallback, cancel, WAL).
import { describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { TypedDataEncoder, Wallet } from 'ethers';
import * as shared from '../src/direct-transport/adapters/shared.js';
import { DirectEngine, DirectLeaseClient } from '../src/direct/index.js';
import type {
  DirectOrder,
  MarketExecutionSpec,
  VenueDirectAdapter,
  VenueTransport,
} from '../src/direct-transport/index.js';
import type { SxbetDirectAdapterOptions, SxbetNativeSigner } from '../src/venue-accounts/index.js';
import { SXBET_V3_ORDER_TYPES } from '../src/venue-accounts/sxbet-signing-v3.js';

// Force fallback control even on hosts where @predictefy/exec-core-node is installed.
const nativeAddon = jest.fn<typeof shared.nativeAddon>();
jest.unstable_mockModule('../src/direct-transport/adapters/shared.js', () => ({
  ...shared,
  nativeAddon,
}));

const { SxbetDirectAdapter } = await import('../src/venue-accounts/index.js');
const { DirectSession, DirectWal, WarmVenuePool } =
  await import('../src/direct-transport/index.js');

// The order inputs match crates/exec-core-napi/ci/sxbet.cjs. The SDK uses the live OBv3 escrow.
const KEY_HEX = '42'.repeat(32);
const OTHER_KEY_HEX = '43'.repeat(32);
const MAKER_ADDRESS = '0x17c5185167401eD00cF5F5b2fc97D9BBfDb7D025';
const OTHER_ADDRESS = '0x5975c152fE58cDcB7E25586A3c9b994A16dbB615';
const BASE_TOKEN = '0x6629Ce1Cf35Cc1329ebB4F63202F3f197b3F050B';
const MAINNET_ESCROW = '0x890482680C3a0116aBB003B17e7D694D13a6c1eB';
const MARKET_HASH = '0x' + 'ab'.repeat(32);
const OTHER_MARKET_HASH = '0x' + 'cd'.repeat(32);
const ORDER_ID = '0x' + '11'.repeat(32);
const OTHER_ORDER_ID = '0x' + '22'.repeat(32);
const FILL_HASH = '0x' + '33'.repeat(32);
const GOLDEN_SALT = '0xfedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const GOLDEN_DIGEST_TRUE = '0xb6440b4eb15ab78686b180cce1495e1aa69d5dfacc8643f1d6223ed9b416eacd';
const GOLDEN_SIG_TRUE =
  '0xa49cf02e278bf1ae5f4f9ea231b7b5e8fed10c095c7c046c0efa7583151a6a2d5d28e66ca0144cbcbc45c1a59e2c30a4575cec697c9a4a464b9b67f0be599de61c';
const GOLDEN_DIGEST_FALSE = '0x8959106b919bd06ef7abb258dbf33dae86676a3dd81359f242c474b2d72439a1';
const GOLDEN_SIG_FALSE =
  '0x0ff207435b802b7734311dba373d81230c19707614cfd5bb439370145821897f20db9b0d1e36d3716400710d409a95ec0815145b0b0c9a646c8f9202fa05105a1c';
const HIGH_S_TWIN =
  '0xa49cf02e278bf1ae5f4f9ea231b7b5e8fed10c095c7c046c0efa7583151a6a2da2d719935febb34343ba3e5a61d3cf5a6351f07d32ae55f57436f69c11dca35b1b';
const API_KEY = 'sxbet-test-api-key-secret';
const NOW_SECONDS = 1_800_000_000 - 3600;
const NOW_MS = NOW_SECONDS * 1000;

const MAINNET_DOMAIN = {
  name: 'OBv3 Escrow',
  version: '1',
  chainId: 4162,
  verifyingContract: MAINNET_ESCROW,
};

const baseOrder: DirectOrder = {
  id: 'client-order-1',
  marketId: `sxbet:${MARKET_HASH}`,
  outcomeId: `${MARKET_HASH}#0`,
  side: 'buy',
  price: 0.625,
  size: 10,
};

const otherOrder: DirectOrder = {
  id: 'client-order-2',
  marketId: OTHER_MARKET_HASH,
  outcomeId: `${OTHER_MARKET_HASH}#1`,
  side: 'sell',
  price: 0.375,
  size: 20,
};

const baseSpec: MarketExecutionSpec = {
  version: 1,
  venue: 'sxbet',
  marketId: baseOrder.marketId,
  outcomeId: baseOrder.outcomeId,
  exchangeContract: MAINNET_ESCROW,
  tickSize: '0.00125',
  minOrderSize: '5',
  feeRateBps: 0,
  negRisk: false,
  takerDelayMs: 0,
  issuedAtMs: NOW_MS,
  expiresAtMs: NOW_MS + 60_000,
  specSeq: 1,
  extra: { baseToken: BASE_TOKEN, oddsLadderStepSize: 125 },
};

const baseOptions: SxbetDirectAdapterOptions = {
  apiKey: API_KEY,
  privateKey: '0x' + KEY_HEX,
  nowMs: () => NOW_MS,
  saltFn: () => GOLDEN_SALT,
};

const adapterFor = (extra: Partial<SxbetDirectAdapterOptions> = {}) =>
  new SxbetDirectAdapter({ ...baseOptions, ...extra });

const jsonResponse = (value: unknown, status = 200) => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
});

function expectNoSecrets(fn: () => unknown, message?: string) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  if (message !== undefined) expect((caught as Error).message).toBe(message);
  const text = inspect(caught, { showHidden: true });
  for (const secret of [KEY_HEX, OTHER_KEY_HEX, API_KEY, GOLDEN_SIG_TRUE, HIGH_S_TWIN]) {
    expect(text).not.toContain(secret);
  }
}

function makeFakeNativeSigner(
  keyHex: string,
  overrides: Partial<SxbetNativeSigner> = {},
): SxbetNativeSigner & { closeCalls: number; signCalls: number } {
  const wallet = new Wallet('0x' + keyHex);
  const state = { closeCalls: 0, signCalls: 0, closed: false };
  return {
    get closed() {
      return state.closed;
    },
    get closeCalls() {
      return state.closeCalls;
    },
    get signCalls() {
      return state.signCalls;
    },
    address: wallet.address,
    signOrder(order, domain) {
      state.signCalls += 1;
      if (state.closed) throw Error('SIGNER_CLOSED');
      const resolvedDomain = domain ?? MAINNET_DOMAIN;
      const digestHex = TypedDataEncoder.hash(
        resolvedDomain,
        SXBET_V3_ORDER_TYPES,
        order,
      ).toLowerCase();
      const signatureHex = wallet.signingKey.sign(digestHex).serialized;
      return { digestHex, signatureHex };
    },
    close() {
      state.closeCalls += 1;
      state.closed = true;
    },
    ...overrides,
  };
}

function makeSessionHarness(
  adapter: VenueDirectAdapter,
  handler: VenueTransport['request'],
  ordersForSpec: readonly DirectOrder[] = [baseOrder],
) {
  const dir = mkdtempSync(join(tmpdir(), 'sxbet-direct-'));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const now = NOW_MS;
  const leaseClient = new DirectLeaseClient({
    baseUrl: 'https://exec.example',
    wallNow: () => now,
    monotonicNow: () => 0,
    fetchFn: async () =>
      Response.json(
        {
          success: true,
          data: {
            leaseId: 'lease-sxbet-1',
            leaseTag: 1,
            epoch: 1,
            expiresAt: new Date(now + 60_000).toISOString(),
            serverNowMs: now,
          },
        },
        { status: 201 },
      ),
  });
  const engine = new DirectEngine({ leaseClient, accountId: 'acct-1' });
  const wal = new DirectWal(join(dir, 'wal.jsonl'));
  const pool = new WarmVenuePool({
    allowedOrigins: [adapter.origin],
    transport: {
      async warmup() {},
      request: handler,
      close() {},
    },
  });
  const signedSpecs = new Map(
    ordersForSpec.map((ord) => {
      const payload: MarketExecutionSpec = {
        ...baseSpec,
        marketId: ord.marketId,
        outcomeId: ord.outcomeId,
      };
      const canonical = JSON.stringify(payload, (_, v: unknown) => {
        if (!v || typeof v !== 'object') return v;
        return Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        );
      });
      const sig = sign(
        null,
        Buffer.from('predictefy.direct.market-spec.v1\n' + canonical),
        privateKey,
      ).toString('base64url');
      return [
        `${ord.marketId}::${ord.outcomeId}`,
        { payload, kid: 'k1', alg: 'Ed25519' as const, sig },
      ];
    }),
  );
  const marketSpecs = {
    keysByKid: new Map([['k1', publicKey]]),
    get(venue: string, marketId: string, outcomeId: string) {
      if (venue !== 'sxbet') return undefined;
      return signedSpecs.get(`${marketId}::${outcomeId}`);
    },
  };
  const copies: unknown[] = [];
  const dropCopies = {
    enqueue(copy: unknown) {
      copies.push(copy);
    },
  };
  return {
    dir,
    wal,
    engine,
    pool,
    copies,
    async start() {
      await engine.acquire({
        venue: 'sxbet',
        ttlSec: 60,
        exposureSlice: 100,
        filledSlice: 100,
        idempotencyKey: 'lease-sxbet-1',
      });
      return new DirectSession({
        engine,
        wal,
        pool,
        adapter,
        marketSpecs,
        dropCopies,
        killSwitch: () => ({
          halts: [],
          breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
        }),
        nowMs: () => now,
      });
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('SxbetDirectAdapter EIP-712 signing & native/fallback lifecycle', () => {
  it('signs for the live OBv3 escrow when the market spec omits the exchange address', () => {
    const adapter = adapterFor({ signer: false });
    try {
      const req = adapter.signOrder(baseOrder, { ...baseSpec, exchangeContract: null }, 0);
      expect(JSON.parse(req.body).orders[0].orderSignature).toBe(GOLDEN_SIG_TRUE);
    } finally {
      adapter.close();
    }
  });

  it('matches golden viem V3 EIP-712 vectors in pure-JS fallback mode', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    try {
      const reqTrue = adapter.signOrder(baseOrder, baseSpec, 0);
      expect(reqTrue.method).toBe('POST');
      expect(reqTrue.path).toBe('/orders-v3');
      expect(reqTrue.headers['x-sx-api-key']).toBe(API_KEY);
      expect(reqTrue.headers['content-type']).toBe('application/json');
      expect(reqTrue.headers['content-length']).toBeUndefined();
      const bodyTrue = JSON.parse(reqTrue.body);
      expect(bodyTrue.waitForOutcome).toBe(true);
      expect(bodyTrue.orders).toHaveLength(1);
      expect(bodyTrue.orders[0]).toEqual({
        marketHash: MARKET_HASH,
        baseToken: BASE_TOKEN,
        totalBetSize: '10000000',
        percentageOdds: '62500000000000000000',
        salt: GOLDEN_SALT,
        expiry: 1_800_000_000,
        maker: MAKER_ADDRESS,
        isMakerBettingOutcomeOne: true,
        timeInForce: 'GTC',
        orderSignature: GOLDEN_SIG_TRUE,
      });

      const outcomeOneFalseSpec = { ...baseSpec, outcomeId: `${MARKET_HASH}#1` };
      const outcomeOneFalseOrder = { ...baseOrder, outcomeId: `${MARKET_HASH}#1` };
      const reqFalse = adapter.signOrder(outcomeOneFalseOrder, outcomeOneFalseSpec, 1);
      const bodyFalse = JSON.parse(reqFalse.body);
      expect(bodyFalse.orders[0].isMakerBettingOutcomeOne).toBe(false);
      expect(bodyFalse.orders[0].orderSignature).toBe(GOLDEN_SIG_FALSE);
      expect(
        TypedDataEncoder.hash(MAINNET_DOMAIN, SXBET_V3_ORDER_TYPES, {
          marketHash: bodyFalse.orders[0].marketHash,
          baseToken: bodyFalse.orders[0].baseToken,
          totalBetSize: bodyFalse.orders[0].totalBetSize,
          percentageOdds: bodyFalse.orders[0].percentageOdds,
          salt: bodyFalse.orders[0].salt,
          expiry: bodyFalse.orders[0].expiry,
          maker: bodyFalse.orders[0].maker,
          isMakerBettingOutcomeOne: false,
        }).toLowerCase(),
      ).toBe(GOLDEN_DIGEST_FALSE);
    } finally {
      adapter.close();
    }
  });

  it('complements odds and flips outcome direction for sell orders and bare market hashes', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({ saltFn: undefined });
    try {
      const spec: MarketExecutionSpec = {
        ...baseSpec,
        marketId: otherOrder.marketId,
        outcomeId: otherOrder.outcomeId,
      };
      const req = adapter.signOrder(otherOrder, spec, 42);
      const signed = JSON.parse(req.body).orders[0];
      expect(signed.marketHash).toBe(OTHER_MARKET_HASH);
      // Selling outcome #1 is equivalent to betting outcome #0 at (1 - 0.375) = 0.625.
      expect(signed.isMakerBettingOutcomeOne).toBe(true);
      expect(signed.totalBetSize).toBe('20000000');
      expect(signed.percentageOdds).toBe('62500000000000000000');
      expect(signed.salt).toBe('0x' + (42).toString(16).padStart(64, '0'));
    } finally {
      adapter.close();
    }
  });

  it('auto-detects native SxbetSigner, owns and closes it once, and rejects wrong native output', () => {
    const fake = makeFakeNativeSigner(KEY_HEX);
    const Ctor = jest.fn(() => fake);
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      SxbetSigner: Ctor,
    } as unknown as shared.NativeAddon);

    const adapter = adapterFor();
    expect(Ctor).toHaveBeenCalledTimes(1);
    const req = adapter.signOrder(baseOrder, baseSpec, 0);
    expect(fake.signCalls).toBe(1);
    expect(JSON.parse(req.body).orders[0].orderSignature).toBe(GOLDEN_SIG_TRUE);

    adapter.close();
    adapter.close();
    expect(fake.closeCalls).toBe(1);
    expectNoSecrets(() => adapter.signOrder(baseOrder, baseSpec, 1), 'SX Bet adapter closed');
    expectNoSecrets(() => adapter.signCancel(ORDER_ID), 'SX Bet adapter closed');
  });

  it('supports borrowed native signer (not closed on adapter.close()) and signer: false fallback', () => {
    const borrowed = makeFakeNativeSigner(KEY_HEX);
    const addonCtor = jest.fn(() => makeFakeNativeSigner(KEY_HEX));
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      SxbetSigner: addonCtor,
    } as unknown as shared.NativeAddon);

    const withBorrowed = new SxbetDirectAdapter({
      apiKey: API_KEY,
      signer: borrowed,
      nowMs: () => NOW_MS,
      saltFn: () => GOLDEN_SALT,
    });
    expect(addonCtor).not.toHaveBeenCalled();
    expect(
      JSON.parse(withBorrowed.signOrder(baseOrder, baseSpec, 0).body).orders[0].orderSignature,
    ).toBe(GOLDEN_SIG_TRUE);
    withBorrowed.close();
    expect(borrowed.closeCalls).toBe(0);

    const forcedFallback = adapterFor({ signer: false });
    expect(addonCtor).not.toHaveBeenCalled();
    expect(
      JSON.parse(forcedFallback.signOrder(baseOrder, baseSpec, 0).body).orders[0].orderSignature,
    ).toBe(GOLDEN_SIG_TRUE);
    forcedFallback.close();
  });

  it('fails closed when native signer returns wrong digest, high-S, wrong v, or foreign signer', () => {
    const badDigest = makeFakeNativeSigner(KEY_HEX, {
      signOrder: () => ({ digestHex: '0x' + '00'.repeat(32), signatureHex: GOLDEN_SIG_TRUE }),
    });
    const highS = makeFakeNativeSigner(KEY_HEX, {
      signOrder: () => ({ digestHex: GOLDEN_DIGEST_TRUE, signatureHex: HIGH_S_TWIN }),
    });
    const badV = makeFakeNativeSigner(KEY_HEX, {
      signOrder: () => ({
        digestHex: GOLDEN_DIGEST_TRUE,
        signatureHex: GOLDEN_SIG_TRUE.slice(0, -2) + '01',
      }),
    });
    const foreignWallet = new Wallet('0x' + OTHER_KEY_HEX);
    const foreignSig = makeFakeNativeSigner(KEY_HEX, {
      signOrder: () => ({
        digestHex: GOLDEN_DIGEST_TRUE,
        signatureHex: foreignWallet.signingKey.sign(GOLDEN_DIGEST_TRUE).serialized,
      }),
    });

    for (const signer of [badDigest, highS, badV, foreignSig]) {
      const adapter = adapterFor({ signer });
      expectNoSecrets(
        () => adapter.signOrder(baseOrder, baseSpec, 0),
        'SX Bet order signing failed',
      );
      adapter.close();
    }

    const wrongMakerNative = makeFakeNativeSigner(OTHER_KEY_HEX);
    nativeAddon.mockReturnValue({
      ABI_VERSION: 1,
      RECORD_LEN: 192,
      SxbetSigner: jest.fn(() => wrongMakerNative),
    } as unknown as shared.NativeAddon);
    expectNoSecrets(() => adapterFor(), 'Invalid SX Bet credentials or options');
    expect(wrongMakerNative.closeCalls).toBe(1);
  });

  it('guards against mid-call close() inside clock, saltFn, and native signer', () => {
    const holder: {
      clock?: InstanceType<typeof SxbetDirectAdapter>;
      salt?: InstanceType<typeof SxbetDirectAdapter>;
      native?: InstanceType<typeof SxbetDirectAdapter>;
    } = {};
    holder.clock = adapterFor({
      signer: false,
      nowMs: () => {
        holder.clock?.close();
        return NOW_MS;
      },
    });
    expectNoSecrets(() => holder.clock!.signOrder(baseOrder, baseSpec, 0), 'SX Bet adapter closed');

    holder.salt = adapterFor({
      signer: false,
      saltFn: () => {
        holder.salt?.close();
        return GOLDEN_SALT;
      },
    });
    expectNoSecrets(() => holder.salt!.signOrder(baseOrder, baseSpec, 0), 'SX Bet adapter closed');

    const reentrant = makeFakeNativeSigner(KEY_HEX, {
      signOrder(order, domain) {
        holder.native?.close();
        const digestHex = TypedDataEncoder.hash(
          domain ?? MAINNET_DOMAIN,
          SXBET_V3_ORDER_TYPES,
          order,
        ).toLowerCase();
        return {
          digestHex,
          signatureHex: new Wallet('0x' + KEY_HEX).signingKey.sign(digestHex).serialized,
        };
      },
    });
    holder.native = adapterFor({ signer: reentrant });
    expectNoSecrets(
      () => holder.native!.signOrder(baseOrder, baseSpec, 0),
      'SX Bet adapter closed',
    );
  });

  it('enforces odds ladder for GTC only, and pins exchangeContract and baseToken', () => {
    nativeAddon.mockReturnValue(undefined);
    const gtc = adapterFor({ timeInForce: 'GTC' });
    const ioc = adapterFor({ timeInForce: 'IOC' });
    try {
      const offLadderOrder: DirectOrder = { ...baseOrder, price: 0.626 };
      const offLadderSpec: MarketExecutionSpec = { ...baseSpec, tickSize: '0.001' };
      expectNoSecrets(
        () => gtc.signOrder(offLadderOrder, offLadderSpec, 0),
        'SX Bet order signing failed',
      );
      const iocBody = JSON.parse(ioc.signOrder(offLadderOrder, offLadderSpec, 0).body).orders[0];
      expect(iocBody.timeInForce).toBe('IOC');
      expect(iocBody.expiry).toBe(NOW_SECONDS + 60);

      expectNoSecrets(
        () => gtc.signOrder(baseOrder, { ...baseSpec, exchangeContract: OTHER_ADDRESS }, 0),
        'SX Bet order signing failed',
      );
      expectNoSecrets(
        () => gtc.signOrder(baseOrder, { ...baseSpec, extra: { baseToken: OTHER_ADDRESS } }, 0),
        'SX Bet order signing failed',
      );
      expectNoSecrets(
        () => gtc.signOrder({ ...baseOrder, size: 4 }, baseSpec, 0),
        'SX Bet order signing failed',
      );
    } finally {
      gtc.close();
      ioc.close();
    }
  });
});

describe('SxbetDirectAdapter parseOrder & parseCancel fail-closed guarantees', () => {
  it('parses all documented V3 order outcomes with strict fill price/quantity validation', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    const ioc = adapterFor({ timeInForce: 'IOC' });
    try {
      // Omitted outcome
      expect(
        adapter.parseOrder(
          jsonResponse({ status: 'success', data: { orders: [{ orderId: ORDER_ID }] } }),
          baseOrder,
        ),
      ).toEqual({ accepted: true, venueOrderId: ORDER_ID });

      // RESTED with zero fill
      expect(
        adapter.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                { orderId: ORDER_ID, status: 'OK', outcome: { state: 'RESTED', fillAmount: '0' } },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: true, venueOrderId: ORDER_ID });

      // FULLY_FILLED with averageOdds (better price than buy limit 0.625)
      expect(
        adapter.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: ORDER_ID,
                  clientOrderId: baseOrder.id,
                  marketHash: MARKET_HASH,
                  maker: MAKER_ADDRESS,
                  totalBetSize: '10000000',
                  percentageOdds: '62500000000000000000',
                  outcome: {
                    state: 'FULLY_FILLED',
                    fillAmount: '10000000',
                    averageOdds: '60000000000000000000',
                    fillHash: FILL_HASH,
                  },
                },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: ORDER_ID,
        fills: [{ fillId: FILL_HASH, size: 10, price: 0.6 }],
      });

      // Sell order PARTIAL_FILL_DONE with complemented averageOdds (0.60 opposite -> 0.40 sell >= 0.375 limit)
      expect(
        ioc.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: OTHER_ORDER_ID,
                  outcome: {
                    state: 'PARTIAL_FILL_DONE',
                    fillAmount: '8000000',
                    averageOdds: '60000000000000000000',
                  },
                },
              ],
            },
          }),
          otherOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: OTHER_ORDER_ID,
        fills: [{ fillId: OTHER_ORDER_ID, size: 8, price: 0.4 }],
      });

      // PARTIAL_FILL_RESTED with avgExecutionPrice
      expect(
        adapter.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: ORDER_ID,
                  outcome: {
                    state: 'PARTIAL_FILL_RESTED',
                    fillAmount: '4000000',
                    avgExecutionPrice: '0.625',
                  },
                },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: ORDER_ID,
        fills: [{ fillId: ORDER_ID, size: 4, price: 0.625 }],
      });

      // CANCELLED with zero fill -> definitive rejection (accepted: false)
      expect(
        ioc.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [{ orderId: ORDER_ID, outcome: { state: 'CANCELLED', fillAmount: '0' } }],
            },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: false, venueOrderId: ORDER_ID });

      // Definitive row FAILED and envelope failure
      expect(
        adapter.parseOrder(
          jsonResponse({
            status: 'success',
            data: { orders: [{ status: 'FAILED', reason: 'INSUFFICIENT_BALANCE' }] },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: false });
      expect(
        adapter.parseOrder(
          jsonResponse({ status: 'failure', errorCode: 'INSUFFICIENT_BALANCE' }),
          baseOrder,
        ),
      ).toEqual({ accepted: false });
    } finally {
      adapter.close();
      ioc.close();
    }
  });

  it('fails closed on malformed JSON, non-2xx, missing fill price/quantity, and contradictory fields', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    const ioc = adapterFor({ timeInForce: 'IOC' });
    try {
      const badResponses = [
        // Non-2xx
        jsonResponse({ status: 'failure', errorCode: 'INSUFFICIENT_BALANCE' }, 400),
        jsonResponse({ status: 'success', data: { orders: [{ orderId: ORDER_ID }] } }, 500),
        jsonResponse({ status: 'success', data: { orders: [{ orderId: ORDER_ID }] } }, 302),
        // Malformed JSON / wrong body type
        { status: 200, body: Buffer.from('{bad') },
        { status: 200, body: Buffer.from('[]') },
        { status: 200, body: 'not-a-buffer' as unknown as Buffer },
        // Contradictory envelope / row fields
        jsonResponse({
          status: 'success',
          errorCode: 'BOOM',
          data: { orders: [{ orderId: ORDER_ID }] },
        }),
        jsonResponse({
          status: 'success',
          error: 'bad',
          data: { orders: [{ orderId: ORDER_ID }] },
        }),
        jsonResponse({ status: 'failure' }),
        jsonResponse({
          status: 'failure',
          errorCode: 'INSUFFICIENT_BALANCE',
          data: { orders: [{ orderId: ORDER_ID }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ status: 'FAILED', orderId: ORDER_ID }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ status: 'FAILED', outcome: { state: 'RESTED' } }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ status: 'OK', orderId: ORDER_ID, reason: 'bad' }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ status: 'OK', orderId: ORDER_ID, success: false }] },
        }),
        jsonResponse({ status: 'success', data: { orders: [] } }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ orderId: ORDER_ID }, { orderId: OTHER_ORDER_ID }] },
        }),
        // Echo mismatches
        jsonResponse({
          status: 'success',
          data: { orders: [{ orderId: ORDER_ID, clientOrderId: 'wrong-id' }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ orderId: ORDER_ID, marketHash: OTHER_MARKET_HASH }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ orderId: ORDER_ID, maker: OTHER_ADDRESS }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ orderId: ORDER_ID, totalBetSize: '9999999' }] },
        }),
        jsonResponse({
          status: 'success',
          data: { orders: [{ orderId: ORDER_ID, percentageOdds: '50000000000000000000' }] },
        }),
        // Missing fill price or quantity
        jsonResponse({
          status: 'success',
          data: {
            orders: [
              { orderId: ORDER_ID, outcome: { state: 'FULLY_FILLED', fillAmount: '10000000' } },
            ],
          },
        }),
        jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                orderId: ORDER_ID,
                outcome: { state: 'FULLY_FILLED', averageOdds: '62500000000000000000' },
              },
            ],
          },
        }),
        jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                orderId: ORDER_ID,
                outcome: {
                  state: 'FULLY_FILLED',
                  fillAmount: '10000000',
                  averageOdds: '62500000000000000000',
                  fillPrice: '0.625',
                },
              },
            ],
          },
        }),
        // Worse than buy limit 0.625
        jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                orderId: ORDER_ID,
                outcome: {
                  state: 'FULLY_FILLED',
                  fillAmount: '10000000',
                  averageOdds: '70000000000000000000',
                },
              },
            ],
          },
        }),
        // Quantity/state contradictions
        jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                orderId: ORDER_ID,
                outcome: {
                  state: 'FULLY_FILLED',
                  fillAmount: '5000000',
                  averageOdds: '62500000000000000000',
                },
              },
            ],
          },
        }),
        jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                orderId: ORDER_ID,
                outcome: {
                  state: 'PARTIAL_FILL_RESTED',
                  fillAmount: '10000000',
                  averageOdds: '62500000000000000000',
                },
              },
            ],
          },
        }),
        jsonResponse({
          status: 'success',
          data: {
            orders: [{ orderId: ORDER_ID, outcome: { state: 'RESTED', fillAmount: '1000000' } }],
          },
        }),
        jsonResponse({
          status: 'success',
          data: {
            orders: [{ orderId: ORDER_ID, outcome: { state: 'CANCELLED', fillAmount: '1000000' } }],
          },
        }),
        jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                orderId: ORDER_ID,
                outcome: { state: 'RESTED', fillAmount: '0', averageOdds: '62500000000000000000' },
              },
            ],
          },
        }),
      ];

      for (const res of badResponses) {
        expectNoSecrets(() => adapter.parseOrder(res, baseOrder), 'Invalid venue response');
      }

      // Unsigned timeInForce tamper check on IOC
      expectNoSecrets(
        () =>
          ioc.parseOrder(
            jsonResponse({
              status: 'success',
              data: { orders: [{ orderId: ORDER_ID, outcome: { state: 'RESTED' } }] },
            }),
            baseOrder,
          ),
        'Invalid venue response',
      );
      // Worse than sell limit 0.375 (opposite odds 0.65 -> sell at 0.35 < 0.375)
      expectNoSecrets(
        () =>
          ioc.parseOrder(
            jsonResponse({
              status: 'success',
              data: {
                orders: [
                  {
                    orderId: OTHER_ORDER_ID,
                    outcome: {
                      state: 'FULLY_FILLED',
                      fillAmount: '20000000',
                      averageOdds: '65000000000000000000',
                    },
                  },
                ],
              },
            }),
            otherOrder,
          ),
        'Invalid venue response',
      );
    } finally {
      adapter.close();
      ioc.close();
    }
  });

  it('signs V3 DELETE cancels and fails closed on ambiguous or contradictory cancel receipts', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    try {
      const req = adapter.signCancel(ORDER_ID);
      expect(req).toEqual({
        method: 'DELETE',
        path: '/orders-v3',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-sx-api-key': API_KEY,
        },
        body: JSON.stringify({ orders: [{ orderId: ORDER_ID }] }),
      });

      expect(
        adapter.parseCancel(
          jsonResponse({
            status: 'success',
            data: {
              cancelled: [{ orderId: ORDER_ID, commandId: 'cmd-1' }],
              notCancelled: [],
              unconfirmed: [],
            },
          }),
          ORDER_ID,
        ),
      ).toBe(true);
      expect(
        adapter.parseCancel(
          jsonResponse({
            status: 'success',
            data: {
              cancelled: [],
              notCancelled: [{ orderId: ORDER_ID, reason: 'ORDER_NOT_FOUND' }],
              unconfirmed: [],
            },
          }),
          ORDER_ID,
        ),
      ).toBe(false);
      // An unconfirmed cancel can still land, so it is neither done nor refused.
      const unconfirmed = [{ orderId: ORDER_ID }];
      for (const notCancelled of [[], [{ orderId: OTHER_ORDER_ID, reason: 'ORDER_NOT_FOUND' }]]) {
        const res = jsonResponse({
          status: 'success',
          data: { cancelled: [], notCancelled, unconfirmed },
        });
        expectNoSecrets(() => adapter.parseCancel(res, ORDER_ID), 'Invalid venue response');
        expectNoSecrets(() => adapter.parseCancel(res), 'Invalid venue response');
      }
      expect(
        adapter.parseCancel(jsonResponse({ status: 'failure', errorCode: 'RATE_LIMIT' }), ORDER_ID),
      ).toBe(false);

      const badCancels = [
        jsonResponse({ status: 'success', data: { cancelled: [{ orderId: ORDER_ID }] } }, 500),
        { status: 200, body: Buffer.from('{bad') },
        jsonResponse({ status: 'success', data: {} }),
        jsonResponse({
          status: 'success',
          data: { cancelled: [], notCancelled: [], unconfirmed: [] },
        }),
        jsonResponse({ status: 'success', data: { cancelled: [{ orderId: OTHER_ORDER_ID }] } }),
        jsonResponse({
          status: 'success',
          data: { cancelled: [{ orderId: ORDER_ID }], unconfirmed: [{ orderId: ORDER_ID }] },
        }),
        jsonResponse({
          status: 'success',
          data: { notCancelled: [{ orderId: ORDER_ID }] },
        }),
        jsonResponse({
          status: 'failure',
          errorCode: 'BAD',
          data: { cancelled: [{ orderId: ORDER_ID }] },
        }),
        jsonResponse({
          status: 'success',
          errorCode: 'BAD',
          data: { cancelled: [{ orderId: ORDER_ID }] },
        }),
        jsonResponse({ status: 'failure' }),
      ];
      for (const res of badCancels) {
        expectNoSecrets(() => adapter.parseCancel(res, ORDER_ID), 'Invalid venue response');
      }
      expectNoSecrets(() => adapter.signCancel('not-a-hash'), 'SX Bet cancel signing failed');
      expectNoSecrets(
        () =>
          adapter.parseCancel(
            jsonResponse({ status: 'success', data: { cancelled: [{ orderId: ORDER_ID }] } }),
            'bad-id',
          ),
        'Invalid venue response',
      );
    } finally {
      adapter.close();
    }
  });

  it('resolves all 5 R1 P1 receipt and cancel safety regressions fail-closed', () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    const fok = adapterFor({ timeInForce: 'FOK' });
    try {
      // 1. [P1] Sell fill price fields: reject ambiguous avgExecutionPrice/fillPrice on sells
      // (only opposite-outcome integer averageOdds is unambiguous on SX Bet V3 sells).
      for (const badOutcome of [
        { state: 'FULLY_FILLED', fillAmount: '20000000', avgExecutionPrice: '0.65' },
        { state: 'FULLY_FILLED', fillAmount: '20000000', fillPrice: '0.65' },
        { state: 'FULLY_FILLED', fillAmount: '20000000', avgExecutionPrice: '0.35' },
        { state: 'FULLY_FILLED', fillAmount: '20000000', fillPrice: '0.35' },
        { state: 'FULLY_FILLED', fillAmount: '20000000', avgExecutionPrice: '0.60' },
        { state: 'FULLY_FILLED', fillAmount: '20000000', fillPrice: '0.60' },
        {
          state: 'FULLY_FILLED',
          fillAmount: '20000000',
          averageOdds: '60000000000000000000',
          avgExecutionPrice: '0.40',
        },
        {
          state: 'FULLY_FILLED',
          fillAmount: '20000000',
          averageOdds: '60000000000000000000',
          fillPrice: '0.60',
        },
        {
          state: 'FULLY_FILLED',
          fillAmount: '20000000',
          averageOdds: '65000000000000000000',
        },
      ]) {
        expectNoSecrets(
          () =>
            adapter.parseOrder(
              jsonResponse({
                status: 'success',
                data: { orders: [{ orderId: OTHER_ORDER_ID, outcome: badOutcome }] },
              }),
              otherOrder,
            ),
          'Invalid venue response',
        );
      }
      expect(
        adapter.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: OTHER_ORDER_ID,
                  outcome: {
                    state: 'FULLY_FILLED',
                    fillAmount: '20000000',
                    averageOdds: '60000000000000000000',
                  },
                },
              ],
            },
          }),
          otherOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: OTHER_ORDER_ID,
        fills: [{ fillId: OTHER_ORDER_ID, size: 20, price: 0.4 }],
      });

      // 2. [P1] FOK PARTIAL_FILL_DONE and partial TIMEOUT must fail closed.
      expect(
        fok.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: ORDER_ID,
                  outcome: {
                    state: 'FULLY_FILLED',
                    fillAmount: '10000000',
                    averageOdds: '62500000000000000000',
                  },
                },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({
        accepted: true,
        venueOrderId: ORDER_ID,
        fills: [{ fillId: ORDER_ID, size: 10, price: 0.625 }],
      });
      expect(
        fok.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [{ orderId: ORDER_ID, outcome: { state: 'CANCELLED', fillAmount: '0' } }],
            },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: false, venueOrderId: ORDER_ID });
      for (const badFok of [
        {
          state: 'PARTIAL_FILL_DONE',
          fillAmount: '5000000',
          averageOdds: '62500000000000000000',
        },
        {
          state: 'PARTIAL_FILL_RESTED',
          fillAmount: '5000000',
          averageOdds: '62500000000000000000',
        },
        {
          state: 'TIMEOUT',
          fillAmount: '5000000',
          averageOdds: '62500000000000000000',
        },
      ]) {
        expectNoSecrets(
          () =>
            fok.parseOrder(
              jsonResponse({
                status: 'success',
                data: { orders: [{ orderId: ORDER_ID, outcome: badFok }] },
              }),
              baseOrder,
            ),
          'Invalid venue response',
        );
      }
      expectNoSecrets(
        () =>
          fok.parseOrder(
            jsonResponse({
              status: 'success',
              data: {
                orders: [
                  {
                    orderId: ORDER_ID,
                    outcome: {
                      state: 'PARTIAL_FILL_DONE',
                      fillAmount: '5000000',
                      averageOdds: '62500000000000000000',
                    },
                  },
                ],
              },
            }),
          ),
        'Invalid venue response',
      );

      // 3. [P1] FAILED / failure branches must validate all echoed identity fields first.
      expect(
        adapter.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                {
                  status: 'FAILED',
                  reason: 'INSUFFICIENT_BALANCE',
                  orderId: '',
                  orderHash: '',
                  clientOrderId: baseOrder.id,
                  marketHash: MARKET_HASH,
                  isMakerBettingOutcomeOne: true,
                  baseToken: BASE_TOKEN.toLowerCase(),
                  maker: MAKER_ADDRESS,
                  totalBetSize: '10000000',
                  percentageOdds: '62500000000000000000',
                },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: false });

      const badFailedReceipts = [
        {
          status: 'success',
          data: {
            orders: [{ status: 'FAILED', reason: 'INSUFFICIENT_BALANCE', orderHash: ORDER_ID }],
          },
        },
        {
          status: 'success',
          data: {
            orders: [{ status: 'FAILED', reason: 'INSUFFICIENT_BALANCE', clientOrderId: 'other' }],
          },
        },
        {
          status: 'success',
          data: {
            orders: [
              { status: 'FAILED', reason: 'INSUFFICIENT_BALANCE', marketHash: OTHER_MARKET_HASH },
            ],
          },
        },
        {
          status: 'success',
          data: {
            orders: [
              { status: 'FAILED', reason: 'INSUFFICIENT_BALANCE', isMakerBettingOutcomeOne: false },
            ],
          },
        },
        {
          status: 'success',
          data: {
            orders: [
              { status: 'FAILED', reason: 'INSUFFICIENT_BALANCE', baseToken: OTHER_ADDRESS },
            ],
          },
        },
        {
          status: 'success',
          data: {
            orders: [
              {
                status: 'FAILED',
                reason: 'INSUFFICIENT_BALANCE',
                order: { isMakerBettingOutcomeOne: false },
              },
            ],
          },
        },
        {
          status: 'failure',
          errorCode: 'INSUFFICIENT_BALANCE',
          marketHash: OTHER_MARKET_HASH,
        },
        {
          status: 'failure',
          errorCode: 'INSUFFICIENT_BALANCE',
          orderHash: ORDER_ID,
        },
        {
          status: 'failure',
          errorCode: 'INSUFFICIENT_BALANCE',
          clientOrderId: 'wrong-client-id',
        },
        {
          status: 'failure',
          errorCode: 'INSUFFICIENT_BALANCE',
          isMakerBettingOutcomeOne: false,
        },
        {
          status: 'failure',
          errorCode: 'INSUFFICIENT_BALANCE',
          baseToken: OTHER_ADDRESS,
        },
        {
          status: 'failure',
          errorCode: 'INSUFFICIENT_BALANCE',
          data: { orders: [{ status: 'FAILED', orderHash: OTHER_ORDER_ID }] },
        },
      ];
      for (const body of badFailedReceipts) {
        expectNoSecrets(
          () => adapter.parseOrder(jsonResponse(body), baseOrder),
          'Invalid venue response',
        );
      }

      // 4. [P1] Echoed isMakerBettingOutcomeOne, baseToken, and orderHash checks on accepted rows.
      expect(
        adapter.parseOrder(
          jsonResponse({
            status: 'success',
            data: {
              orders: [
                {
                  orderId: ORDER_ID,
                  orderHash: ORDER_ID.toUpperCase().replace('0X', '0x'),
                  isMakerBettingOutcomeOne: true,
                  baseToken: BASE_TOKEN.toLowerCase(),
                  order: {
                    isMakerBettingOutcomeOne: true,
                    baseToken: BASE_TOKEN,
                  },
                  outcome: {
                    state: 'RESTED',
                    fillAmount: '0',
                    isMakerBettingOutcomeOne: true,
                    baseToken: BASE_TOKEN.toLowerCase(),
                  },
                },
              ],
            },
          }),
          baseOrder,
        ),
      ).toEqual({ accepted: true, venueOrderId: ORDER_ID });

      const badIdentityEchoes = [
        { orderId: ORDER_ID, isMakerBettingOutcomeOne: false },
        { orderId: ORDER_ID, isMakerBettingOutcomeOne: 'true' },
        { orderId: ORDER_ID, isMakerBettingOutcomeOne: 1 },
        { orderId: ORDER_ID, isMakerBettingOutcomeOne: null },
        { orderId: ORDER_ID, baseToken: OTHER_ADDRESS },
        { orderId: ORDER_ID, baseToken: 'not-an-address' },
        { orderId: ORDER_ID, baseToken: 123 },
        { orderId: ORDER_ID, baseToken: null },
        { orderId: ORDER_ID, orderHash: OTHER_ORDER_ID },
        { orderId: ORDER_ID, order: { isMakerBettingOutcomeOne: false } },
        { orderId: ORDER_ID, order: { baseToken: OTHER_ADDRESS } },
        { orderId: ORDER_ID, order: 'bad' },
        {
          orderId: ORDER_ID,
          outcome: { state: 'RESTED', fillAmount: '0', isMakerBettingOutcomeOne: false },
        },
        {
          orderId: ORDER_ID,
          outcome: { state: 'RESTED', fillAmount: '0', baseToken: OTHER_ADDRESS },
        },
      ];
      for (const row of badIdentityEchoes) {
        expectNoSecrets(
          () =>
            adapter.parseOrder(
              jsonResponse({ status: 'success', data: { orders: [row] } }),
              baseOrder,
            ),
          'Invalid venue response',
        );
      }
      expectNoSecrets(
        () =>
          adapter.parseOrder(
            jsonResponse({
              status: 'success',
              isMakerBettingOutcomeOne: false,
              data: { orders: [{ orderId: ORDER_ID }] },
            }),
            baseOrder,
          ),
        'Invalid venue response',
      );
      expectNoSecrets(
        () =>
          adapter.parseOrder(
            jsonResponse({
              status: 'success',
              data: { baseToken: OTHER_ADDRESS, orders: [{ orderId: ORDER_ID }] },
            }),
            baseOrder,
          ),
        'Invalid venue response',
      );

      // 5. [P1] Cancel entries with contradictory error fields must never return true.
      expect(
        adapter.parseCancel(
          jsonResponse({
            status: 'success',
            data: {
              cancelled: [
                {
                  orderId: ORDER_ID,
                  status: 'CANCELLED',
                  success: true,
                  cancelled: true,
                  error: null,
                  errorCode: '',
                },
              ],
            },
          }),
          ORDER_ID,
        ),
      ).toBe(true);

      const badCancelEntries = [
        { orderId: ORDER_ID, errorCode: 'ORDER_NOT_FOUND' },
        { orderId: ORDER_ID, error: 'ORDER_NOT_FOUND' },
        { orderId: ORDER_ID, error: true },
        { orderId: ORDER_ID, error: { code: 'ERR' } },
        { orderId: ORDER_ID, errorMessage: 'Order not found' },
        { orderId: ORDER_ID, reason: 'ORDER_NOT_FOUND' },
        { orderId: ORDER_ID, reason: 'FAILED' },
        { orderId: ORDER_ID, success: false },
        { orderId: ORDER_ID, ok: false },
        { orderId: ORDER_ID, cancelled: false },
        { orderId: ORDER_ID, status: 'FAILED' },
        { orderId: ORDER_ID, status: 'ERROR' },
        { orderId: ORDER_ID, status: 'NOT_CANCELLED' },
        { orderId: ORDER_ID, status: 'CANCEL_PENDING' },
        { orderId: ORDER_ID, status: 'ACTIVE' },
        { orderId: ORDER_ID, status: '' },
      ];
      for (const entry of badCancelEntries) {
        expectNoSecrets(
          () =>
            adapter.parseCancel(
              jsonResponse({ status: 'success', data: { cancelled: [entry] } }),
              ORDER_ID,
            ),
          'Invalid venue response',
        );
      }
      for (const badEnvelope of [
        { status: 'success', errorMessage: 'failed', data: { cancelled: [{ orderId: ORDER_ID }] } },
        { status: 'success', reason: 'failed', data: { cancelled: [{ orderId: ORDER_ID }] } },
        { status: 'success', success: false, data: { cancelled: [{ orderId: ORDER_ID }] } },
        { status: 'success', cancelled: false, data: { cancelled: [{ orderId: ORDER_ID }] } },
        {
          status: 'success',
          data: { errorCode: 'ORDER_NOT_FOUND', cancelled: [{ orderId: ORDER_ID }] },
        },
        {
          status: 'success',
          data: { status: 'FAILED', cancelled: [{ orderId: ORDER_ID }] },
        },
        {
          status: 'success',
          data: { success: false, cancelled: [{ orderId: ORDER_ID }] },
        },
      ]) {
        expectNoSecrets(
          () => adapter.parseCancel(jsonResponse(badEnvelope), ORDER_ID),
          'Invalid venue response',
        );
      }
    } finally {
      adapter.close();
      fok.close();
    }
  });
});

describe('SxbetDirectAdapter DirectSession & WAL integration (zero #pending leak)', () => {
  it.each([
    { state: 'TIMEOUT' },
    { state: 'TIMEOUT', fillAmount: '0' },
    { state: 'TIMEOUT', fillAmount: '4000000', avgExecutionPrice: '0.625' },
  ])('holds the order reservation for an unknown SX Bet outcome %j', async (outcome) => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor();
    const harness = makeSessionHarness(adapter, async () =>
      jsonResponse({ status: 'success', data: { orders: [{ orderId: ORDER_ID, outcome }] } }),
    );
    const session = await harness.start();
    try {
      await expect(session.placeOrder(baseOrder)).rejects.toThrow('Venue outcome unknown');
      expect(harness.wal.hasReservation('lease-sxbet-1', baseOrder.id)).toBe(true);
    } finally {
      session.close();
      adapter.close();
      harness.cleanup();
    }
  });

  it('commits accepted fills, releases definitive rejects, and holds WAL on unknown errors without leaking state', async () => {
    nativeAddon.mockReturnValue(undefined);
    const adapter = adapterFor({ saltFn: (s) => '0x' + BigInt(s).toString(16).padStart(64, '0') });
    let step = 0;
    const harness = makeSessionHarness(adapter, async () => {
      step += 1;
      if (step === 1) throw Error('socket reset');
      if (step === 2) {
        return jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                orderId: OTHER_ORDER_ID,
                marketHash: OTHER_MARKET_HASH,
                outcome: {
                  state: 'FULLY_FILLED',
                  fillAmount: '20000000',
                  averageOdds: '62500000000000000000',
                },
              },
            ],
          },
        });
      }
      if (step === 3) {
        return jsonResponse({
          status: 'success',
          data: {
            orders: [
              {
                status: 'FAILED',
                reason: 'INSUFFICIENT_BALANCE',
                marketHash: OTHER_MARKET_HASH,
                orderHash: OTHER_ORDER_ID,
              },
            ],
          },
        });
      }
      if (step === 4) {
        return jsonResponse({
          status: 'success',
          data: { orders: [{ status: 'FAILED', reason: 'INSUFFICIENT_BALANCE' }] },
        });
      }
      if (step === 5) {
        return jsonResponse({
          status: 'success',
          data: { cancelled: [{ orderId: OTHER_ORDER_ID }], notCancelled: [], unconfirmed: [] },
        });
      }
      return jsonResponse({ status: 'success', data: {} }, 502);
    }, [baseOrder, otherOrder]);

    const session = await harness.start();
    try {
      // 1. Transport error leaves WAL reservation held and does NOT pollute adapter state.
      await expect(session.placeOrder(baseOrder)).rejects.toThrow('Venue outcome unknown');
      expect(harness.wal.hasReservation('lease-sxbet-1', baseOrder.id)).toBe(true);

      // 2. Subsequent different order parses cleanly using per-request order pass-through.
      const filled = await session.placeOrder(otherOrder);
      expect(filled).toEqual({
        accepted: true,
        venueOrderId: OTHER_ORDER_ID,
        fills: [{ fillId: OTHER_ORDER_ID, size: 20, price: 0.375 }],
      });
      expect(harness.wal.hasReservation('lease-sxbet-1', otherOrder.id)).toBe(true);

      // 3. Mismatched FAILED receipt must NOT release WAL reservation.
      const mismatchedRejectOrder: DirectOrder = { ...baseOrder, id: 'client-order-mismatch' };
      await expect(session.placeOrder(mismatchedRejectOrder)).rejects.toThrow(
        'Venue outcome unknown',
      );
      expect(harness.wal.hasReservation('lease-sxbet-1', mismatchedRejectOrder.id)).toBe(true);

      // 4. Definitive rejection releases reservation.
      const rejectedOrder: DirectOrder = { ...baseOrder, id: 'client-order-3' };
      const rejected = await session.placeOrder(rejectedOrder);
      expect(rejected).toEqual({ accepted: false, venueOrderId: undefined, fills: undefined });
      expect(harness.wal.hasReservation('lease-sxbet-1', rejectedOrder.id)).toBe(false);

      // 5. Cancel succeeds and then fails closed on 502.
      expect(await session.cancelOrder(OTHER_ORDER_ID)).toBe(true);
      await expect(session.cancelOrder(OTHER_ORDER_ID)).rejects.toThrow('Cancellation failed');
    } finally {
      session.close();
      adapter.close();
      harness.cleanup();
    }
  });
});

describe('SxbetDirectAdapter adversarial boundary fuzzing', () => {
  it('fails closed on null, sparse arrays, bad types, extreme floats, and blank IDs', () => {
    nativeAddon.mockReturnValue(undefined);
    const sparse: unknown[] = [];
    sparse[2] = 'hole';

    for (const badOpts of [
      null,
      undefined,
      sparse,
      'bad',
      { apiKey: '', privateKey: KEY_HEX },
      { apiKey: 'bad\nkey', privateKey: KEY_HEX },
      { apiKey: API_KEY, privateKey: 'not-hex' },
      { apiKey: API_KEY, privateKey: KEY_HEX, origin: 'http://api.sx.bet' },
      { apiKey: API_KEY, privateKey: KEY_HEX, origin: 'https://api.sx.bet/path' },
      { apiKey: API_KEY, privateKey: KEY_HEX, expirySeconds: 0 },
      { apiKey: API_KEY, privateKey: KEY_HEX, expirySeconds: Number.POSITIVE_INFINITY },
      { apiKey: API_KEY, privateKey: KEY_HEX, maker: OTHER_ADDRESS },
      { apiKey: API_KEY, privateKey: KEY_HEX, baseToken: OTHER_ADDRESS },
      { apiKey: API_KEY, privateKey: KEY_HEX, oddsLadderStepSize: 0 },
      { apiKey: API_KEY, privateKey: KEY_HEX, domain: { ...MAINNET_DOMAIN, version: '2' } },
      {
        apiKey: API_KEY,
        privateKey: KEY_HEX,
        domain: { ...MAINNET_DOMAIN, salt: '0x' + '00'.repeat(32) },
      },
      { apiKey: API_KEY, origin: 'https://api.toronto.sx.bet', privateKey: KEY_HEX },
    ]) {
      expectNoSecrets(
        () => new SxbetDirectAdapter(badOpts as SxbetDirectAdapterOptions),
        'Invalid SX Bet credentials or options',
      );
    }

    const adapter = adapterFor();
    try {
      for (const badOrder of [
        null,
        undefined,
        sparse,
        { ...baseOrder, id: '' },
        { ...baseOrder, id: '   ' },
        { ...baseOrder, id: 'a\u0000b' },
        { ...baseOrder, marketId: ' ' },
        { ...baseOrder, outcomeId: '' },
        { ...baseOrder, side: 'long' },
        { ...baseOrder, price: Number.NaN },
        { ...baseOrder, price: Number.POSITIVE_INFINITY },
        { ...baseOrder, price: Number.NEGATIVE_INFINITY },
        { ...baseOrder, price: 0 },
        { ...baseOrder, price: 1 },
        { ...baseOrder, size: Number.NaN },
        { ...baseOrder, size: 1e308 },
        { ...baseOrder, size: -5 },
      ]) {
        expectNoSecrets(
          () => adapter.signOrder(badOrder as DirectOrder, baseSpec, 0),
          'SX Bet order signing failed',
        );
      }

      for (const badSalt of [
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        expectNoSecrets(
          () => adapter.signOrder(baseOrder, baseSpec, badSalt),
          'SX Bet order signing failed',
        );
      }

      for (const badCancel of [null, undefined, sparse, '', '   ', '0x1234', ORDER_ID.slice(2)]) {
        expectNoSecrets(
          () => adapter.signCancel(badCancel as string),
          'SX Bet cancel signing failed',
        );
      }
    } finally {
      adapter.close();
    }
  });
});
