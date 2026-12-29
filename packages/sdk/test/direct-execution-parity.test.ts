import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TypedDataEncoder, Wallet } from 'ethers';
import { DirectEngine, DirectLeaseClient, type KillSwitchState } from '../src/direct/index.js';
import {
  DirectSession,
  DirectWal,
  WarmVenuePool,
  type DirectOrder,
  type MarketExecutionSpec,
  type VenueTransport,
} from '../src/direct-transport/index.js';
import {
  POLYMARKET_APPROVAL_CONTRACTS,
  POLYMARKET_MAX_PUSD_APPROVAL_ERROR_CODE,
  PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
  PolymarketDirectAdapter,
  PolymarketMaxPusdApprovalRequiredError,
  PredictfunAccountClient,
  PredictfunDirectAdapter,
  WalletApprovalRequiredError,
} from '../src/index.js';
import { jsonResponse } from './helpers.js';

const PRIVATE_KEY = '0x' + '11'.repeat(32);
const wallet = new Wallet(PRIVATE_KEY);
const ADDRESS = wallet.address;
const NOW = 1_800_000_000_000;
const PREDICT_ORDER_ID = '56787576552609415';
const PREDICT_EXCHANGE = '0x00000000009b45227835cf7dFfe6385d4EE937CC';
const ZERO_HASH = '0x' + '00'.repeat(32);
const UNIT = 10n ** 18n;

const keys = generateKeyPairSync('ed25519');
const dirs: string[] = [];

function signSpec(spec: MarketExecutionSpec) {
  const canonical = JSON.stringify(spec, (_, v: unknown) => {
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
  const sig = sign(
    null,
    Buffer.from('predictefy.direct.market-spec.v1\n' + canonical),
    keys.privateKey,
  );
  return { alg: 'Ed25519' as const, kid: 'test', payload: spec, sig: sig.toString('base64url') };
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

const polyOrder: DirectOrder = {
  id: 'poly-1',
  marketId: 'cond-1',
  outcomeId: '987654321',
  side: 'buy',
  price: 0.4,
  size: 10,
};

function makePolySpec(negRisk = false): MarketExecutionSpec {
  return {
    version: 1,
    venue: 'polymarket',
    marketId: polyOrder.marketId,
    outcomeId: polyOrder.outcomeId,
    exchangeContract: negRisk
      ? POLYMARKET_APPROVAL_CONTRACTS.negRiskExchange
      : POLYMARKET_APPROVAL_CONTRACTS.ctfExchange,
    tickSize: '0.01',
    minOrderSize: '1',
    feeRateBps: 0,
    negRisk,
    takerDelayMs: 0,
    issuedAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    specSeq: 1,
  };
}

function makePolyAdapter(chainId = 137): PolymarketDirectAdapter {
  return new PolymarketDirectAdapter({
    address: ADDRESS,
    privateKeyHex: PRIVATE_KEY,
    apiKey: 'api-key-1',
    apiSecret: 'MTIzNDU2Nzg5MGFiY2RlZg==',
    apiPassphrase: 'pass',
    chainId,
    nativeSigner: false,
  });
}

async function makePolySession(opts: {
  adapter: PolymarketDirectAdapter;
  negRisk: boolean;
  exposureSlice?: number;
  leaseId?: string;
  requestImpl: VenueTransport['request'];
}) {
  const dir = makeTempDir('poly-direct-parity-');
  const wal = new DirectWal(join(dir, 'orders'));
  const leaseId = opts.leaseId ?? 'lease-poly';
  const fetchFn = jest.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json(
      {
        success: true,
        data: {
          leaseId,
          leaseTag: 1,
          epoch: 1,
          expiresAt: new Date(NOW + 60_000).toISOString(),
          serverNowMs: NOW,
        },
      },
      { status: 201 },
    ),
  );
  const leaseClient = new DirectLeaseClient({
    baseUrl: 'https://exec.example',
    fetchFn,
    monotonicNow: () => 0,
    wallNow: () => NOW,
  });
  const engine = new DirectEngine({
    leaseClient,
    accountId: 'acct',
    initialSeq32: wal.leaseState(leaseId).nextSeq32,
  });
  await engine.acquire({
    venue: 'polymarket',
    ttlSec: 60,
    exposureSlice: opts.exposureSlice ?? 4,
    filledSlice: 100,
    idempotencyKey: `acq-${leaseId}`,
  });
  const pool = new WarmVenuePool({
    allowedOrigins: [opts.adapter.origin],
    transport: {
      warmup: async () => undefined,
      request: opts.requestImpl,
      close: () => undefined,
    },
  });
  const state: KillSwitchState = {
    halts: [],
    breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
  };
  const spec = signSpec(makePolySpec(opts.negRisk));
  const session = new DirectSession({
    engine,
    wal,
    pool,
    adapter: opts.adapter,
    killSwitch: () => state,
    nowMs: () => NOW,
    dropCopies: { enqueue: () => undefined },
    marketSpecs: { get: () => spec, keysByKid: new Map([['test', keys.publicKey]]) },
  });
  return { session, wal, leaseId };
}

function venueReply(body: unknown, status = 400) {
  return {
    status,
    body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    reused: true,
  };
}

describe('PolymarketDirectAdapter + DirectSession max-pUSD parity with Python', () => {
  it.each([
    [400, { error: 'max-pUSD approval required' }],
    [409, { code: 'MAX_PUSD_APPROVAL_REQUIRED' }],
    [400, 'max-pUSD approval required'],
    [
      200,
      {
        success: false,
        errorMsg: 'max-pUSD approval required',
        orderID: '',
        takingAmount: '0',
        transactionsHashes: [],
      },
    ],
    [400, { status: 400, error: 'max-pUSD approval required' }],
  ])(
    'raises PolymarketMaxPusdApprovalRequiredError with verified spenders and releases WAL on status=%i',
    async (status, body) => {
      const adapter = makePolyAdapter();
      const replies = [
        venueReply(body, status),
        venueReply({ success: true, orderID: 'v-live', status: 'live' }, 200),
      ];
      const { session, wal, leaseId } = await makePolySession({
        adapter,
        negRisk: false,
        exposureSlice: 4,
        requestImpl: async () => replies.shift()!,
      });
      try {
        let caught: unknown;
        try {
          await session.placeOrder(polyOrder);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(PolymarketMaxPusdApprovalRequiredError);
        expect(caught).toBeInstanceOf(WalletApprovalRequiredError);
        const typed = caught as PolymarketMaxPusdApprovalRequiredError;
        expect(typed.status).toBe(409);
        expect(typed.code).toBe(POLYMARKET_MAX_PUSD_APPROVAL_ERROR_CODE);
        expect(typed.retryable).toBe(false);
        expect(typed.exchange).toBe('polymarket');
        expect(typed.spenders).toEqual([POLYMARKET_APPROVAL_CONTRACTS.ctfExchange]);
        expect(typed.walletPrompt).toContain(POLYMARKET_APPROVAL_CONTRACTS.ctfExchange);
        // Reservation was released so a second order fits within the 4 USD exposureSlice.
        expect(wal.leaseState(leaseId).reserved.units).toBe(0n);
        expect(wal.hasReservation(leaseId, polyOrder.id)).toBe(false);
        await expect(session.placeOrder({ ...polyOrder, id: 'poly-2' })).resolves.toEqual({
          accepted: true,
          venueOrderId: 'v-live',
          fills: undefined,
        });
      } finally {
        session.close();
        adapter.close();
      }
    },
  );

  it('keeps spenders isolated across interleaved concurrent sessions sharing one adapter', async () => {
    const adapter = makePolyAdapter();
    let releaseFirst!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });

    const ctf = await makePolySession({
      adapter,
      negRisk: false,
      leaseId: 'lease-ctf',
      requestImpl: async () => {
        notifyFirstStarted();
        await firstInFlight;
        return venueReply({ error: 'max-pUSD approval required' }, 400);
      },
    });
    const negRisk = await makePolySession({
      adapter,
      negRisk: true,
      leaseId: 'lease-negrisk',
      requestImpl: async () => venueReply({ error: 'unlimited pUSD allowance required' }, 400),
    });

    try {
      const p1 = ctf.session.placeOrder(polyOrder).catch((err: unknown) => err);
      await firstStarted;
      // Second session completes while first is still in flight on the shared adapter.
      const err2 = await negRisk.session.placeOrder(polyOrder).catch((err: unknown) => err);
      releaseFirst();
      const err1 = await p1;

      expect(err1).toBeInstanceOf(PolymarketMaxPusdApprovalRequiredError);
      expect(err2).toBeInstanceOf(PolymarketMaxPusdApprovalRequiredError);
      expect((err1 as PolymarketMaxPusdApprovalRequiredError).spenders).toEqual([
        POLYMARKET_APPROVAL_CONTRACTS.ctfExchange,
      ]);
      expect((err2 as PolymarketMaxPusdApprovalRequiredError).spenders).toEqual([
        POLYMARKET_APPROVAL_CONTRACTS.negRiskExchange,
        POLYMARKET_APPROVAL_CONTRACTS.negRiskAdapter,
      ]);
      expect(ctf.wal.leaseState(ctf.leaseId).reserved.units).toBe(0n);
      expect(negRisk.wal.leaseState(negRisk.leaseId).reserved.units).toBe(0n);
    } finally {
      ctf.session.close();
      negRisk.session.close();
      adapter.close();
    }
  });

  it('standalone adapter.parseOrder returns empty spenders and skips non-Polygon chains', () => {
    const poly = makePolyAdapter(137);
    const amoy = makePolyAdapter(80002);
    try {
      let caught: unknown;
      try {
        poly.parseOrder(venueReply({ error: 'max-pUSD approval required' }, 400));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PolymarketMaxPusdApprovalRequiredError);
      expect((caught as PolymarketMaxPusdApprovalRequiredError).spenders).toEqual([]);
      expect((caught as PolymarketMaxPusdApprovalRequiredError).message).toMatch(
        /no spender is verified/i,
      );
      expect(() =>
        amoy.parseOrder(venueReply({ error: 'max-pUSD approval required' }, 400)),
      ).toThrow('Invalid venue response');
    } finally {
      poly.close();
      amoy.close();
    }
  });

  it.each([
    [400, { success: false, orderID: '0xabc', error: 'max-pUSD approval required' }],
    [400, { error: { message: 'max-pUSD approval required', orderID: 123 } }],
    [400, { status: 'matched', error: 'max-pUSD approval required' }],
    [400, { transactionsHashes: ['0xabc'], error: 'max-pUSD approval required' }],
    [400, { takingAmount: '0.5', error: 'max-pUSD approval required' }],
    [400, '{"error":"max-pUSD approval required","orderID":"0xabc'],
    [400, '{"error":"max-pUSD approval required","orderID":"v","orderID":null}'],
    [400, 'Order matched. Max pUSD approval required.'],
    [400, { error: 'max-pUSD approval required', detail: 'x'.repeat(4097) }],
    [400, { token: 'USDC', requiredAllowance: 'max' }],
    [400, { error: 'not enough balance / allowance' }],
    [400, null],
    [400, 'NaN'],
    [408, { error: 'max-pUSD approval required' }],
    [425, { error: 'max-pUSD approval required' }],
    [429, { error: 'max-pUSD approval required' }],
    [502, { error: 'max-pUSD approval required' }],
  ])(
    'fails closed and keeps WAL reservation on ambiguous/adversarial reply status=%i',
    async (status, body) => {
      const adapter = makePolyAdapter();
      const { session, wal, leaseId } = await makePolySession({
        adapter,
        negRisk: false,
        exposureSlice: 4,
        requestImpl: async () => venueReply(body, status),
      });
      try {
        await expect(session.placeOrder(polyOrder)).rejects.toThrow('Venue outcome unknown');
        expect(wal.leaseState(leaseId).reserved.units).toBeGreaterThan(0n);
        expect(wal.hasReservation(leaseId, polyOrder.id)).toBe(true);
      } finally {
        session.close();
        adapter.close();
      }
    },
  );
});

describe('Predict.fun Jan 4 dual-protocol TS-vs-Python parity', () => {
  const predictSpecBase: MarketExecutionSpec = {
    version: 1,
    venue: 'predictfun',
    marketId: '42',
    outcomeId: '101',
    exchangeContract: null,
    tickSize: '0.01',
    minOrderSize: '1',
    feeRateBps: 200,
    negRisk: false,
    takerDelayMs: 0,
    issuedAtMs: NOW,
    expiresAtMs: NOW + 60_000,
    specSeq: 1,
  };

  it('routes recovered Predict order IDs (> MAX_SAFE_INTEGER) and explicit protocol on cancel after restart, and handles 4xx refusals', () => {
    const adapter = new PredictfunDirectAdapter({
      apiKey: 'key',
      authToken: 'token',
      address: ADDRESS,
      privateKeyHex: PRIVATE_KEY,
      nativeSigner: false,
      nowMs: () => NOW,
    });
    try {
      // Unrouted legacy adapter stays legacy unless explicit protocol is passed.
      expect(() => adapter.signCancel(PREDICT_ORDER_ID)).toThrow(/on-chain/);
      expect(adapter.signCancel(PREDICT_ORDER_ID, 'PREDICT')).toMatchObject({
        path: '/v2/orders/remove',
        body: JSON.stringify({ ids: [PREDICT_ORDER_ID] }),
      });

      // Routed adapter recognizes recovered Predict 64-bit order IDs after restart.
      const routed = adapter.withMarketRouting(async () => jsonResponse({ success: true }));
      expect(routed.signCancel(PREDICT_ORDER_ID)).toMatchObject({
        path: '/v2/orders/remove',
        body: JSON.stringify({ ids: [PREDICT_ORDER_ID] }),
      });
      // Explicit LEGACY override still refuses off-chain cancel.
      expect(() => adapter.signCancel(PREDICT_ORDER_ID, 'LEGACY')).toThrow(/on-chain/);
      // Definite HTTP 4xx refusal returns false instead of throwing Invalid venue response.
      expect(
        routed.parseCancel(
          venueReply({ success: false, error: 'order_not_found' }, 404),
          PREDICT_ORDER_ID,
        ),
      ).toBe(false);
      // Unclear 4xx/5xx error still fails closed.
      expect(() =>
        routed.parseCancel(
          venueReply({ success: false, error: 'service_unavailable' }, 503),
          PREDICT_ORDER_ID,
        ),
      ).toThrow('Invalid venue response');
      // Confirmed removal returns true.
      expect(
        routed.parseCancel(
          venueReply({ success: true, removed: [PREDICT_ORDER_ID] }, 200),
          PREDICT_ORDER_ID,
        ),
      ).toBe(true);
    } finally {
      adapter.close();
    }
  });

  it('supports spec.extra.is_yield_bearing and isYieldBearing default and fails closed on conflicts', () => {
    const adapter = new PredictfunDirectAdapter({
      apiKey: 'key',
      authToken: 'token',
      address: ADDRESS,
      privateKeyHex: PRIVATE_KEY,
      nativeSigner: false,
      isYieldBearing: true,
      nowMs: () => NOW,
    });
    const order: DirectOrder = {
      id: 'pf-yb-1',
      marketId: '42',
      outcomeId: '101',
      side: 'buy',
      price: 0.4,
      size: 10,
    };
    try {
      // snake_case is_yield_bearing + token_id parity with Python.
      const req = adapter.signOrder(
        order,
        {
          ...predictSpecBase,
          exchangeContract: PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
          extra: { is_yield_bearing: true, token_id: '101' },
        },
        1,
      );
      expect(req.path).toBe('/v1/orders');

      // Conflicting isYieldBearing vs is_yield_bearing must fail closed.
      expect(() =>
        adapter.signOrder(
          { ...order, id: 'pf-yb-2' },
          {
            ...predictSpecBase,
            exchangeContract: PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
            extra: { isYieldBearing: true, is_yield_bearing: false },
          },
          2,
        ),
      ).toThrow('Predict.fun order signing failed');

      // Conflicting tokenId vs token_id must fail closed.
      expect(() =>
        adapter.signOrder(
          { ...order, id: 'pf-yb-3' },
          {
            ...predictSpecBase,
            exchangeContract: PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
            extra: { tokenId: '101', token_id: '102' },
          },
          3,
        ),
      ).toThrow('Predict.fun order signing failed');
    } finally {
      adapter.close();
    }
  });

  it('releases unsent PredictfunDirectAdapter bindings on DirectSession pre-send abort so retry succeeds', async () => {
    const dir = makeTempDir('pf-unsent-release-');
    const wal = new DirectWal(join(dir, 'orders'));
    let clock = NOW;
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json(
        {
          success: true,
          data: {
            leaseId: 'lease-pf',
            leaseTag: 1,
            epoch: 1,
            expiresAt: new Date(NOW + 120_000).toISOString(),
            serverNowMs: NOW,
          },
        },
        { status: 201 },
      ),
    );
    const leaseClient = new DirectLeaseClient({
      baseUrl: 'https://exec.example',
      fetchFn,
      monotonicNow: () => clock - NOW,
      wallNow: () => clock,
    });
    const engine = new DirectEngine({ leaseClient, accountId: 'acct', initialSeq32: 0 });
    await engine.acquire({
      venue: 'predictfun',
      ttlSec: 120,
      exposureSlice: 50,
      filledSlice: 100,
      idempotencyKey: 'acq-pf',
    });

    const adapter = new PredictfunDirectAdapter({
      apiKey: 'key',
      authToken: 'token',
      address: ADDRESS,
      privateKeyHex: PRIVATE_KEY,
      nativeSigner: false,
      nowMs: () => clock,
    });
    const marketFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/markets/42') {
        return jsonResponse({
          success: true,
          data: {
            id: 42,
            categorySlug: 'cup',
            decimalPrecision: 2,
            tradingStatus: 'OPEN',
            outcomes: [
              { indexSet: 1, name: 'YES', onChainId: '101', positionId: '1000000000000000000' },
              { indexSet: 2, name: 'NO', onChainId: '102', positionId: '202' },
            ],
          },
        });
      }
      if (url.pathname === '/v1/categories/cup') {
        return jsonResponse({ success: true, data: { slug: 'cup', protocol: 'PREDICT' } });
      }
      if (url.pathname === '/v2/orders/fee-estimate') {
        return jsonResponse({
          success: true,
          data: {
            collateral: '4000000000000000000',
            maxFee: '1',
            requiredCollateral: '4000000000000000001',
          },
        });
      }
      throw new Error(`unexpected ${url.pathname}`);
    };
    const routed = adapter.withMarketRouting(marketFetch);
    let expireDuringSign = true;
    const wrappedAdapter = {
      ...routed,
      signOrder: async (o: Readonly<DirectOrder>, s: MarketExecutionSpec, salt: number) => {
        const req = await routed.signOrder(o, s, salt);
        if (expireDuringSign) {
          expireDuringSign = false;
          clock = NOW + 60_000; // Spec expires after signing, before dispatch!
        }
        return req;
      },
    };
    const pool = new WarmVenuePool({
      allowedOrigins: [adapter.origin],
      transport: {
        warmup: async () => undefined,
        request: async (req) => {
          const parsed = JSON.parse(String(req.body));
          return venueReply(
            { success: true, data: { orderId: PREDICT_ORDER_ID, orderHash: parsed.order.hash } },
            201,
          );
        },
        close: () => undefined,
      },
    });
    const state: KillSwitchState = {
      halts: [],
      breakers: { walError: false, feedStaleMs: 0, leaseQuarantined: false },
    };
    let currentSpec = signSpec({ ...predictSpecBase, issuedAtMs: NOW, expiresAtMs: NOW + 60_000 });
    const session = new DirectSession({
      engine,
      wal,
      pool,
      adapter: wrappedAdapter,
      killSwitch: () => state,
      nowMs: () => clock,
      dropCopies: { enqueue: () => undefined },
      marketSpecs: { get: () => currentSpec, keysByKid: new Map([['test', keys.publicKey]]) },
    });
    const order: DirectOrder = {
      id: 'pf-retry-1',
      marketId: '42',
      outcomeId: '101',
      side: 'buy',
      price: 0.4,
      size: 10,
    };
    try {
      await expect(session.placeOrder(order)).rejects.toThrow('Market spec expired');
      // Refresh spec and retry the exact same order ID: unsent binding must have been released!
      currentSpec = signSpec({
        ...predictSpecBase,
        issuedAtMs: clock,
        expiresAtMs: clock + 60_000,
        specSeq: 2,
      });
      await expect(session.placeOrder(order)).resolves.toEqual({
        accepted: true,
        venueOrderId: PREDICT_ORDER_ID,
        fills: undefined,
      });
    } finally {
      session.close();
      adapter.close();
    }
  });

  it('accepts hosted Predict MARKET order when server clock is slightly ahead of client clock', async () => {
    const position = '1000000000000000000';
    const domain = {
      name: 'predict.fun Exchange',
      version: '1',
      chainId: 56,
      verifyingContract: PREDICT_EXCHANGE,
    };
    const types = {
      Order: [
        { name: 'salt', type: 'uint256' },
        { name: 'maker', type: 'address' },
        { name: 'positionId', type: 'uint256' },
        { name: 'makerAmount', type: 'uint256' },
        { name: 'takerAmount', type: 'uint256' },
        { name: 'side', type: 'uint8' },
        { name: 'expiration', type: 'uint256' },
        { name: 'builder', type: 'bytes32' },
      ],
    };
    const eip712Domain = [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ];
    // Server clock 5s ahead of client clock -> expiration = now + 305.
    const expiration = Math.floor(Date.now() / 1000) + 305;
    const order = {
      salt: '123456',
      maker: ADDRESS,
      positionId: position,
      makerAmount: String(4n * UNIT),
      takerAmount: String(10n * UNIT),
      side: 0,
      expiration,
      builder: ZERO_HASH,
    };
    const unsigned = {
      venue: 'predictfun',
      protocol: 'PREDICT',
      buildVersion: 3,
      marketId: 42,
      domain,
      types: { EIP712Domain: eip712Domain, ...types },
      primaryType: 'Order',
      order,
      message: { ...order },
      structHash: TypedDataEncoder.hash(domain, types, order),
      exchangeAddress: PREDICT_EXCHANGE,
      currencyAddress: '0x55d398326f99059fF775485246999027B3197955',
      currencyDecimal: 18,
      price: String((4n * UNIT) / 10n),
      selfTradePrevention: 'CANCEL_MAKER',
      timeInForce: 'IOC',
      slippageBps: 0,
      isMinAmountOut: false,
    };
    const client = new PredictfunAccountClient({
      credentials: { apiKey: 'key', privateKey: PRIVATE_KEY },
      buildOrder: async () => ({
        venue: 'predictfun',
        intent: 'order',
        status: 'built',
        executionId: 'exec-skew',
        unsigned,
        submittedArtifact: null,
        venueRef: null,
        notionalUsd: 4.5,
        feeEstimate: null,
        error: null,
      }),
      reserveOrder: async () => ({
        reservationToken: 'tok',
        reservedNotional: 4.5,
        expiresAt: 'later',
      }),
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/markets/42') {
          return jsonResponse({
            success: true,
            data: {
              id: 42,
              categorySlug: 'cup',
              decimalPrecision: 2,
              tradingStatus: 'OPEN',
              outcomes: [
                { indexSet: 1, name: 'YES', onChainId: '101', positionId: position },
                { indexSet: 2, name: 'NO', onChainId: '102', positionId: '202' },
              ],
            },
          });
        }
        if (url.pathname === '/v1/categories/cup') {
          return jsonResponse({ success: true, data: { slug: 'cup', protocol: 'PREDICT' } });
        }
        if (url.pathname === '/v1/auth/message') {
          return jsonResponse({ success: true, data: { message: 'login' } });
        }
        if (url.pathname === '/v1/auth') {
          return jsonResponse({ success: true, data: { token: 'jwt' } });
        }
        if (url.pathname === '/v2/orders/fee-estimate') {
          return jsonResponse({
            success: true,
            data: {
              collateral: String(4n * UNIT),
              maxFee: '1',
              requiredCollateral: String(4n * UNIT + 1n),
            },
          });
        }
        const sent = JSON.parse(String(init?.body));
        return jsonResponse({
          success: true,
          data: { orderId: PREDICT_ORDER_ID, orderHash: sent.order.hash },
        });
      },
    });
    const signer = {
      signTypedData: async (data: {
        domain: Record<string, unknown>;
        types: Record<string, ReadonlyArray<{ name: string; type: string }>>;
        message: Record<string, unknown>;
      }) => wallet.signTypedData(data.domain, { Order: [...data.types.Order!] }, data.message),
    };
    const submitted = await client.createOrder(
      {
        outcome: 42,
        outcomeSide: 'YES',
        owner: ADDRESS,
        isBuy: true,
        strategy: 'MARKET',
        size: 10,
        slippageBps: 0,
      },
      signer,
    );
    expect(submitted.orderId).toBe(PREDICT_ORDER_ID);
  });
});
