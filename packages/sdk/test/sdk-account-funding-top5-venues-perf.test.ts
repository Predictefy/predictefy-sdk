import { constants, createHash, createPrivateKey, generateKeyPairSync, verify } from 'node:crypto';
import { SDK_VERSION } from '../src/version.js';
import { describe, expect, it, jest } from '@jest/globals';
import { Interface, TypedDataEncoder, Wallet } from 'ethers';
import { AccountClient } from '../src/account/index.js';
import { FundingClient } from '../src/funding/index.js';
import {
  HyperliquidAccountClient,
  HyperliquidDirectAdapter,
  buildApproveAgent,
  buildSendAsset,
  buildUserSetAbstraction,
} from '../src/venue-accounts/hyperliquid.js';
import {
  KalshiAccountClient,
  KalshiDirectAdapter,
  buildKalshiRequestHeaders,
  resolveKalshiHosts,
} from '../src/venue-accounts/kalshi.js';
import {
  LimitlessAccountClient,
  LimitlessDirectAdapter,
  buildLimitlessOrder,
  buildLimitlessRequestHeaders,
  signLimitlessOrder,
} from '../src/venue-accounts/limitless.js';
import {
  POLYMARKET_APPROVAL_CONTRACTS,
  POLYMARKET_CTF_EXCHANGE,
  POLYMARKET_DOMAIN_NAME,
  POLYMARKET_DOMAIN_VERSION,
  POLYMARKET_NEG_RISK_CTF_EXCHANGE,
  PolymarketAccountClient,
  PolymarketDirectAdapter,
  PolymarketMaxPusdApprovalRequiredError,
  buildPolymarketHmacSignature,
  buildPolymarketL1AuthTypedData,
  buildPolymarketL2Headers,
  buildPolymarketOrderPayload,
  detectPolymarketCtfApprovalRequirement,
  detectPolymarketMaxPusdApprovalRequirement,
  evaluatePolymarketSellCtfApproval,
  polymarketDepositWalletSignatureSuffix,
  signPolymarketServerOrder,
} from '../src/venue-accounts/polymarket.js';
import {
  PREDICTFUN_CTF_EXCHANGE,
  PREDICTFUN_EIP712_TYPES,
  PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
  PREDICTFUN_USDT_BSC,
  PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
  PredictfunAccountClient,
  PredictfunDirectAdapter,
  buildPredictfunOrderPayload,
  signPredictfunServerOrder,
} from '../src/venue-accounts/predictfun.js';
import { createVenueAccountsClient } from '../src/venue-accounts/index.js';
import {
  NetworkError,
  NotSupportedError,
  PredictefyError,
  ValidationError,
} from '../src/errors.js';
import { HttpClient } from '../src/http.js';
import type { MarketExecutionSpec } from '../src/direct-transport/market-spec.js';
import type { DirectOrder } from '../src/direct-transport/direct-session.js';
import type { ClobTypedDataSigner } from '../src/types.js';
import type { SdkVolumeObservation } from '../src/volume-observations.js';
import { SdkVolumeReporter } from '../src/volume-reporter.js';
import { fakeFetch, jsonResponse, ok } from './helpers.js';

// Captured on unmodified baseline across all 7 modules before hot-path optimizations.
const EXPECTED_GOLDEN_PARITY_SHA256 =
  '36d49a9aec5e44bab8dfdaf7f2d36de4322cd788156d31a8cd36709470829467';

const FIXED_CLOCK_MS = 1_750_000_000_000;
const TEST_PRIVATE_KEY = `0x${'11'.repeat(32)}`;
const TEST_WALLET = new Wallet(TEST_PRIVATE_KEY);
const TEST_ADDRESS = TEST_WALLET.address;
const OTHER_ADDRESS = '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD';
const DEPOSIT_WALLET = '0x2222222222222222222222222222222222222222';
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const POLY_API_KEY = 'pm-perf-api-key';
const POLY_SECRET = 'MTIzNDU2Nzg5MGFiY2RlZg==';
const POLY_PASSPHRASE = 'pm-perf-passphrase';
const LIMITLESS_SCOPED_KEY = 'lmts-scoped-key';
const LIMITLESS_SCOPED_SECRET = Buffer.from('limitless-perf-secret-32-bytes!!').toString('base64');
const KALSHI_API_KEY = 'kalshi-perf-key-id';

function deterministicEd25519Pem(): string {
  // PKCS#8 DER prefix for Ed25519 private key + fixed 32-byte test-only seed.
  const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.alloc(32, 0x22),
  ]);
  return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
    .export({ format: 'pem', type: 'pkcs8' })
    .toString();
}

const KALSHI_ED25519_PEM = deterministicEd25519Pem();

const WALLET_TYPED_DATA_SIGNER: ClobTypedDataSigner = {
  async signTypedData(typedData) {
    const cleanTypes: Record<string, Array<{ name: string; type: string }>> = {};
    for (const [key, fields] of Object.entries(typedData.types)) {
      if (key === 'EIP712Domain') continue;
      cleanTypes[key] = fields.map((f) => ({ name: f.name, type: f.type }));
    }
    return TEST_WALLET.signTypedData(typedData.domain, cleanTypes, typedData.message);
  },
};

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

function sha256Hex(value: unknown): string {
  // Normalize the lockstep SDK_VERSION in headers and volume observations so version bumps preserve the golden digest.
  const normalized = canonicalJson(value).replaceAll(SDK_VERSION, '1.0.0-beta.24');
  return createHash('sha256').update(normalized).digest('hex');
}

function makePolymarketUnsignedOrder(negRisk = false) {
  const verifyingContract = negRisk ? POLYMARKET_NEG_RISK_CTF_EXCHANGE : POLYMARKET_CTF_EXCHANGE;
  const domain = {
    name: POLYMARKET_DOMAIN_NAME,
    version: POLYMARKET_DOMAIN_VERSION,
    chainId: 137,
    verifyingContract,
  };
  const order = {
    salt: '123456789',
    maker: TEST_ADDRESS,
    signer: TEST_ADDRESS,
    tokenId: '987654321',
    makerAmount: '4000000',
    takerAmount: '10000000',
    side: '0',
    signatureType: '0',
    timestamp: String(FIXED_CLOCK_MS),
    metadata: ZERO_BYTES32,
    builder: ZERO_BYTES32,
    expiration: '0',
  };
  const orderTypes = {
    Order: [
      { name: 'salt', type: 'uint256' },
      { name: 'maker', type: 'address' },
      { name: 'signer', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'makerAmount', type: 'uint256' },
      { name: 'takerAmount', type: 'uint256' },
      { name: 'side', type: 'uint8' },
      { name: 'signatureType', type: 'uint8' },
      { name: 'timestamp', type: 'uint256' },
      { name: 'metadata', type: 'bytes32' },
      { name: 'builder', type: 'bytes32' },
    ],
  };
  const message = {
    salt: order.salt,
    maker: order.maker,
    signer: order.signer,
    tokenId: order.tokenId,
    makerAmount: order.makerAmount,
    takerAmount: order.takerAmount,
    side: 0,
    signatureType: 0,
    timestamp: order.timestamp,
    metadata: order.metadata,
    builder: order.builder,
  };
  const structHash = TypedDataEncoder.hash(domain, orderTypes, message);
  return {
    buildVersion: 2,
    polymarketProtocolVersion: 'v1',
    primaryType: 'Order',
    domain,
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      ...orderTypes,
    },
    order,
    message,
    structHash,
    orderType: 'GTC',
    postOnly: true,
    marketId: '520123',
  };
}

function makePredictfunUnsignedOrder() {
  const domain = {
    name: 'predict.fun CTF Exchange',
    version: '1',
    chainId: 56,
    verifyingContract: PREDICTFUN_CTF_EXCHANGE,
  };
  const order = {
    salt: '98765',
    maker: TEST_ADDRESS,
    signer: TEST_ADDRESS,
    taker: ZERO_ADDRESS,
    tokenId: '555111',
    makerAmount: '4200000000000000000',
    takerAmount: '10000000000000000000',
    expiration: '4102444800',
    nonce: '0',
    feeRateBps: '200',
    side: '0',
    signatureType: '0',
  };
  const message = {
    salt: order.salt,
    maker: order.maker,
    signer: order.signer,
    taker: order.taker,
    tokenId: order.tokenId,
    makerAmount: order.makerAmount,
    takerAmount: order.takerAmount,
    expiration: order.expiration,
    nonce: order.nonce,
    feeRateBps: order.feeRateBps,
    side: 0,
    signatureType: 0,
  };
  const orderTypes = {
    Order: PREDICTFUN_EIP712_TYPES.Order.map((f) => ({ name: f.name, type: f.type })),
  };
  const structHash = TypedDataEncoder.hash(domain, orderTypes, message);
  return {
    venue: 'predictfun',
    buildVersion: 1,
    primaryType: 'Order',
    domain,
    types: PREDICTFUN_EIP712_TYPES,
    order,
    message,
    structHash,
    exchangeAddress: PREDICTFUN_CTF_EXCHANGE,
    currencyAddress: PREDICTFUN_USDT_BSC,
    currencyDecimal: 18,
    marketId: 42,
    strategy: 'LIMIT',
    pricePerShare: '420000000000000000',
    isPostOnly: true,
  };
}

function makeSpec(
  overrides: Pick<
    MarketExecutionSpec,
    | 'venue'
    | 'marketId'
    | 'outcomeId'
    | 'tickSize'
    | 'minOrderSize'
    | 'negRisk'
    | 'exchangeContract'
    | 'feeRateBps'
  >,
): MarketExecutionSpec {
  return {
    version: 1,
    takerDelayMs: 0,
    issuedAtMs: FIXED_CLOCK_MS,
    expiresAtMs: FIXED_CLOCK_MS + 60_000,
    specSeq: 1,
    ...overrides,
  };
}

function makeVenueResponse(status: number, body: unknown) {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'),
    receivedAtMs: FIXED_CLOCK_MS,
  };
}

class RecordingVolumeReporter extends SdkVolumeReporter {
  readonly observations: SdkVolumeObservation[] = [];

  constructor() {
    super({ baseUrl: 'https://reads.example.test' });
  }

  override report(obs: SdkVolumeObservation): void {
    this.observations.push(obs);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function normalizeObservationsForGolden(
  observations: readonly SdkVolumeObservation[],
): Array<
  Omit<SdkVolumeObservation, 'eventId' | 'reportedAt'> & { eventId: string; reportedAt: string }
> {
  return observations.map((obs) => {
    expect(obs.eventId).toMatch(UUID_RE);
    expect(obs.reportedAt).toMatch(ISO_TS_RE);
    return {
      ...obs,
      eventId: '<uuid>',
      // Keep venue-supplied fill timestamps; normalize wall-clock order_reference timestamps.
      reportedAt: obs.eventKind === 'observed_fill' ? obs.reportedAt : '<wall-clock>',
    };
  });
}

async function computeSevenModuleGoldenSnapshot(): Promise<Record<string, unknown>> {
  // 1. funding/index.ts
  const http = new HttpClient({
    apiKey: 'pk_test',
    baseUrl: 'https://reads.example.test',
    fetchFn: async () => ok({}),
  });
  const funding = new FundingClient(http, async () => ok({}));
  const fundingGolden = {
    approvalPoly: funding.buildApprovalTx({ venue: 'polymarket', amount: '25.5' }),
    approvalLimitless: funding.buildApprovalTx({
      venue: 'limitless',
      amount: '100',
      marketSpender: '0xe3E00BA3a9888d1DE4834269f62ac008b4BB5C47',
    }),
    approvalPredictfun: funding.buildApprovalTx({
      venue: 'predictfun',
      amount: '12.345678',
      marketSpender: PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
    }),
    approvalRain: funding.buildApprovalTx({
      venue: 'rain',
      amount: '50',
      marketSpender: OTHER_ADDRESS,
    }),
    depositHl: funding.buildDepositTx({ venue: 'hyperliquid', amount: '123.456789' }),
    withdrawHl: funding.buildWithdrawRequest({
      venue: 'hyperliquid',
      destination: OTHER_ADDRESS,
      amount: '12.340000',
      timeMs: FIXED_CLOCK_MS,
    }),
    wrapPoly: funding.buildCollateralWrapTxs({ amount: '25.5', to: TEST_ADDRESS }),
    depositWalletPoly: funding.buildDepositWalletFundingTx({
      depositWallet: DEPOSIT_WALLET,
      amount: '10.25',
    }),
    withdrawReqPoly: funding.createPolymarketWithdrawalRequest({
      address: TEST_ADDRESS,
      toChainId: '42161',
      toTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      recipientAddr: OTHER_ADDRESS,
      builderCode: 'predictefy-sdk',
    }),
    sxOrbit: funding.buildSxOrbitDepositTxs({
      amount: '50.5',
      recipient: OTHER_ADDRESS,
      maxGas: '200000',
      gasPriceBid: '1000000000',
      data: '0x1234',
    }),
  };

  // 2. account/index.ts
  const accountRecorder = new RecordingVolumeReporter();
  const hostedFetch = fakeFetch(
    jsonResponse({
      success: true,
      data: [
        {
          venue: 'polymarket',
          accountId: TEST_ADDRESS,
          currency: 'USDC',
          kind: 'cash',
          total: 100,
          available: 90,
          locked: 10,
          asOf: '2026-07-18T00:00:00.000Z',
        },
      ],
      nextCursor: 'cursor-next',
      totalCount: 1,
      meta: {
        asOf: '2026-07-18T00:00:00.000Z',
        provenance: { source: 'venue_api', visibility: 'public', derived: false },
        cached: false,
      },
    }),
  );
  const localFetch = fakeFetch(
    jsonResponse({ balance: 15000, portfolio_value: 2000 }),
    jsonResponse([
      {
        blockTimestamp: '2026-07-18T04:00:00.000Z',
        market: { conditionId: 'cond-1', slug: 'btc-up', title: 'BTC up?' },
        outcomeIndex: 0,
        outcomeTokenAmounts: ['1250000', '0'],
        outcomeTokenNetCost: '562500',
        transactionHash: `0x${'ab'.repeat(32)}`,
        collateralAmount: '562500',
        outcomeTokenAmount: '1250000',
        outcomeTokenPrice: '0.45',
        strategy: 'Buy',
      },
    ]),
  );
  const accountHttp = new HttpClient({
    apiKey: 'pk_test',
    baseUrl: 'https://reads.example.test',
    fetchFn: hostedFetch.fn,
  });
  const venueAccounts = createVenueAccountsClient({
    fetchImpl: localFetch.fn,
    clock: () => FIXED_CLOCK_MS,
    venueCredentials: {
      kalshi: { apiKeyId: KALSHI_API_KEY, privateKeyPem: KALSHI_ED25519_PEM },
      limitless: { scopedApiKey: LIMITLESS_SCOPED_KEY, scopedApiSecret: LIMITLESS_SCOPED_SECRET },
    },
  });
  const accountClient = new AccountClient(accountHttp, venueAccounts, {
    reporter: accountRecorder,
    accountAlias: `acct_${'a1'.repeat(16)}`,
  });
  const hostedBalances = await accountClient.fetchBalances({
    venue: 'polymarket',
    accountId: TEST_ADDRESS,
    limit: 10,
  });
  const kalshiLocalBalances = await accountClient.fetchBalances({
    venue: 'kalshi',
    accountId: 'owner',
  });
  const limitlessLocalFills = await accountClient.fetchFills({
    venue: 'limitless',
    accountId: 'owner',
  });
  const accountGolden = {
    hostedBalances,
    kalshiLocalBalances,
    limitlessLocalFills,
    reportedObservations: normalizeObservationsForGolden(accountRecorder.observations),
  };

  // 3. venue-accounts/polymarket.ts
  const polyUnsigned = makePolymarketUnsignedOrder(false);
  const polySigned = await signPolymarketServerOrder(
    polyUnsigned,
    WALLET_TYPED_DATA_SIGNER,
    TEST_ADDRESS,
    {
      isBuy: true,
      price: 0.4,
      size: 10,
      owner: TEST_ADDRESS,
      outcome: '520123',
      outcomeSide: 'YES',
      postOnly: true,
    },
    {
      marketId: '520123',
      conditionId: `0x${'cd'.repeat(32)}`,
      yesTokenId: '987654321',
      noTokenId: '987654322',
      negRisk: false,
    },
  );
  const polyPayload = buildPolymarketOrderPayload(polyUnsigned, polySigned.signature, POLY_API_KEY);
  const polySuffix = polymarketDepositWalletSignatureSuffix(
    polyUnsigned.order,
    polyUnsigned.domain,
  );
  const polyFetch = fakeFetch(
    jsonResponse({ data: { value: 42.5 } }),
    jsonResponse({
      data: [
        {
          condition_id: '0xcond1',
          token_id: '101',
          outcome: 'Yes',
          current_size: '15.5',
          avg_price: '0.45',
          current_price: '0.52',
          unrealized_pnl: '1.085',
        },
        { condition_id: '0xcond2', token_id: '102', current_size: '0' },
      ],
    }),
    jsonResponse({
      next_cursor: 'MTAw',
      data: [
        {
          id: 'ord-1',
          status: 'LIVE',
          market: '0xcond1',
          asset_id: '101',
          side: 'BUY',
          original_size: '10',
          size_matched: '2.5',
          price: '0.42',
          order_type: 'GTC',
          created_at: '1750000000',
        },
      ],
    }),
    jsonResponse({
      next_cursor: 'LTE=',
      data: [
        {
          id: 'ord-1',
          status: 'LIVE',
          market: '0xcond1',
          asset_id: '101',
          side: 'BUY',
          original_size: '10',
          size_matched: '2.5',
          price: '0.42',
          order_type: 'GTC',
          created_at: '1750000000',
        },
        {
          id: 'ord-2',
          status: 'LIVE',
          market: '0xcond1',
          asset_id: '102',
          side: 'SELL',
          original_size: '5',
          size_matched: '1',
          price: '0.55',
          order_type: 'GTD',
          created_at: '2026-07-18T01:02:03.000Z',
        },
      ],
    }),
    jsonResponse({ canceled: ['ord-1'], not_canceled: {} }),
  );
  const polyClient = new PolymarketAccountClient({
    fetchImpl: polyFetch.fn,
    clock: () => FIXED_CLOCK_MS,
    address: TEST_ADDRESS,
    apiKey: POLY_API_KEY,
    secret: POLY_SECRET,
    passphrase: POLY_PASSPHRASE,
  });
  const polyDirect = new PolymarketDirectAdapter({
    address: TEST_ADDRESS,
    privateKeyHex: TEST_PRIVATE_KEY,
    apiKey: POLY_API_KEY,
    apiSecret: POLY_SECRET,
    apiPassphrase: POLY_PASSPHRASE,
    nativeSigner: false,
  });
  const polySpec = makeSpec({
    venue: 'polymarket',
    marketId: '520123',
    outcomeId: '987654321',
    tickSize: '0.01',
    minOrderSize: '1',
    negRisk: false,
    exchangeContract: POLYMARKET_CTF_EXCHANGE,
    feeRateBps: 0,
  });
  const polyDirectOrder: DirectOrder = {
    id: 'ord-direct-1',
    marketId: '520123',
    outcomeId: '987654321',
    side: 'buy',
    price: 0.42,
    size: 10,
  };
  const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(FIXED_CLOCK_MS);
  let polyDirectReq: ReturnType<PolymarketDirectAdapter['signOrder']>;
  let polyDirectCancelReq: ReturnType<PolymarketDirectAdapter['signCancel']>;
  try {
    polyDirectReq = polyDirect.signOrder(polyDirectOrder, polySpec, 777);
    polyDirectCancelReq = polyDirect.signCancel('venue-ord-1');
  } finally {
    dateNowSpy.mockRestore();
  }
  const polyDirectParsed = polyDirect.parseOrder(
    makeVenueResponse(200, {
      success: true,
      orderID: 'venue-ord-1',
      status: 'matched',
      takingAmount: '10',
      makingAmount: '4.2',
      transactionsHashes: ['0xtx1'],
    }),
    polyDirectOrder,
    polySpec,
  );
  const polyDirectCancelParsed = polyDirect.parseCancel(
    makeVenueResponse(200, { canceled: ['venue-ord-1'] }),
  );
  polyDirect.close();

  const polymarketGolden = {
    l1Auth: buildPolymarketL1AuthTypedData(TEST_ADDRESS, 1_750_000_000, 0),
    hmac: buildPolymarketHmacSignature(POLY_SECRET, 1_750_000_000, 'GET', '/data/orders'),
    l2Headers: buildPolymarketL2Headers(
      {
        address: TEST_ADDRESS,
        apiKey: POLY_API_KEY,
        secret: POLY_SECRET,
        passphrase: POLY_PASSPHRASE,
      },
      1_750_000_000,
      'POST',
      '/order',
      '{"a":1}',
    ),
    signed: polySigned,
    payload: polyPayload,
    suffix: polySuffix,
    maxPusdPrompt: detectPolymarketMaxPusdApprovalRequirement(
      { code: 'max_pusd_approval_required', token: 'pUSD' },
      { exchange: 'ctf' },
    ),
    maxPusdDenied: detectPolymarketMaxPusdApprovalRequirement({
      message: 'max pUSD approval is not required',
    }),
    ctfPrompt: detectPolymarketCtfApprovalRequirement(
      { code: 'POLYMARKET_CTF_APPROVAL_REQUIRED' },
      { side: 'SELL', exchange: 'neg_risk' },
    ),
    ctfReadiness: evaluatePolymarketSellCtfApproval({
      side: 'SELL',
      exchange: 'ctf',
      approvals: { [POLYMARKET_APPROVAL_CONTRACTS.ctfExchange]: true },
    }),
    balance: await polyClient.fetchBalance(),
    positions: await polyClient.fetchPositions(),
    openOrders: await polyClient.fetchOpenOrders(
      { address: TEST_ADDRESS },
      { marketId: '0xcond1' },
    ),
    cancel: await polyClient.cancelOrder('ord-1', { address: TEST_ADDRESS }),
    directReq: polyDirectReq,
    directCancelReq: polyDirectCancelReq,
    directParsed: polyDirectParsed,
    directCancelParsed: polyDirectCancelParsed,
  };

  // 4. venue-accounts/kalshi.ts
  const kalshiRecorder = new RecordingVolumeReporter();
  const kalshiFetch = fakeFetch(
    jsonResponse({
      fills: [
        {
          fill_id: 'fill-1',
          order_id: 'k-ord-1',
          market_ticker: 'KXTEST',
          side: 'yes',
          action: 'buy',
          count_fp: '5.00',
          yes_price_dollars: '0.5500',
          created_time: '2026-07-18T00:00:00Z',
        },
      ],
    }),
    jsonResponse(
      {
        orders: [
          {
            order_id: 'k-batch-2',
            client_order_id: 'cid-2',
            fill_count: '1.00',
            remaining_count: '4.00',
            average_fill_price: '0.5600',
            ts_ms: FIXED_CLOCK_MS,
          },
          {
            order_id: 'k-batch-1',
            client_order_id: 'cid-1',
            fill_count: '0.00',
            remaining_count: '10.00',
            ts_ms: FIXED_CLOCK_MS,
          },
          {
            order_id: 'k-extra',
            client_order_id: 'cid-unmatched',
            note: `echo ${KALSHI_API_KEY}`,
          },
        ],
      },
      { status: 201 },
    ),
    jsonResponse({
      orders: [
        { order_id: 'k-batch-1', reduced_by: '10.00', ts_ms: FIXED_CLOCK_MS },
        { order_id: 'k-batch-2', reduced_by: '4.00', ts_ms: FIXED_CLOCK_MS },
      ],
    }),
  );
  const kalshiClient = new KalshiAccountClient({
    credentials: { apiKeyId: KALSHI_API_KEY, privateKeyPem: KALSHI_ED25519_PEM },
    fetchImpl: kalshiFetch.fn,
    clock: () => FIXED_CLOCK_MS,
    volumeReporter: kalshiRecorder,
    volumeAccountAlias: `acct_${'b2'.repeat(16)}`,
  });
  const kalshiFills = await kalshiClient.fetchFills({ limit: 5 });
  const kalshiBatchCreate = await kalshiClient.batchCreateOrders([
    {
      marketId: 'KXTEST',
      outcomeId: 'yes',
      side: 'buy',
      type: 'limit',
      amount: 10,
      price: 0.56,
      clientOrderId: 'cid-1',
    },
    {
      marketId: 'KXTEST',
      outcomeId: 'yes',
      side: 'sell',
      type: 'limit',
      amount: 5,
      price: 0.6125,
      clientOrderId: 'cid-2',
    },
  ]);
  const kalshiBatchCancel = await kalshiClient.batchCancelOrders(['k-batch-1', 'k-batch-2']);
  const kalshiDirect = new KalshiDirectAdapter({
    apiKeyId: KALSHI_API_KEY,
    privateKeyPem: KALSHI_ED25519_PEM,
    nowMs: () => FIXED_CLOCK_MS,
    nativeSigner: false,
  });
  const kalshiSpec = makeSpec({
    venue: 'kalshi',
    marketId: 'KXTEST',
    outcomeId: 'yes',
    tickSize: '0.01',
    minOrderSize: '1',
    negRisk: false,
    exchangeContract: null,
    feeRateBps: 0,
  });
  const kalshiDirectOrder: DirectOrder = {
    id: 'k-direct-1',
    marketId: 'KXTEST',
    outcomeId: 'yes',
    side: 'buy',
    price: 0.55,
    size: 10,
  };
  const kalshiDirectReq = kalshiDirect.signOrder(kalshiDirectOrder, kalshiSpec, 1);
  const kalshiDirectParsed = kalshiDirect.parseOrder(
    makeVenueResponse(200, {
      order_id: 'k-venue-1',
      client_order_id: 'k-direct-1',
      fill_count: '4.00',
      remaining_count: '6.00',
      average_fill_price: '0.5400',
      side: 'bid',
    }),
  );
  const kalshiDirectCancelReq = kalshiDirect.signCancel('k-venue-1', 'KXTEST');
  const kalshiDirectCancelParsed = kalshiDirect.parseCancel(
    makeVenueResponse(200, { order_id: 'k-venue-1', reduced_by: '6.00' }),
  );
  kalshiDirect.close();

  const kalshiGolden = {
    hosts: resolveKalshiHosts('https://external-api.kalshi.com'),
    headers: buildKalshiRequestHeaders({
      credentials: { apiKeyId: KALSHI_API_KEY, privateKeyPem: KALSHI_ED25519_PEM },
      method: 'get',
      path: '/trade-api/v2/portfolio/balance?limit=10',
      clock: () => FIXED_CLOCK_MS,
    }),
    fills: kalshiFills,
    batchCreate: kalshiBatchCreate,
    batchCancel: kalshiBatchCancel,
    observations: normalizeObservationsForGolden(kalshiRecorder.observations),
    directReq: kalshiDirectReq,
    directParsed: kalshiDirectParsed,
    directCancelReq: kalshiDirectCancelReq,
    directCancelParsed: kalshiDirectCancelParsed,
  };

  // 5. venue-accounts/limitless.ts
  const rawLimitlessOrder = buildLimitlessOrder({
    owner: TEST_ADDRESS,
    tokenId: '123456789',
    side: 'buy',
    amount: 10,
    price: 0.45,
    feeRateBps: 100,
    salt: 424242,
    expiration: 0,
  });
  const signedLimitlessOrder = await signLimitlessOrder(TEST_PRIVATE_KEY, rawLimitlessOrder);
  const limitlessFetch = fakeFetch(
    jsonResponse({
      orders: [{ id: 'l-ord-1', side: 'BUY', price: '0.45', quantity: '2.5', status: 'LIVE' }],
    }),
    jsonResponse({
      orders: [{ id: 'l-ord-2', side: 'SELL', price: '0.60', quantity: '3', status: 'MATCHED' }],
    }),
  );
  const limitlessClient = new LimitlessAccountClient({
    credentials: {
      scopedApiKey: LIMITLESS_SCOPED_KEY,
      scopedApiSecret: LIMITLESS_SCOPED_SECRET,
    },
    fetchImpl: limitlessFetch.fn,
    clock: () => FIXED_CLOCK_MS,
  });
  const limitlessOpen = await limitlessClient.fetchOpenOrders('btc-up');
  const limitlessClosed = await limitlessClient.fetchClosedOrders('btc-up');
  const limitlessDirect = new LimitlessDirectAdapter({
    privateKey: TEST_PRIVATE_KEY,
    ownerId: 99,
    scopedApiKey: LIMITLESS_SCOPED_KEY,
    scopedApiSecret: LIMITLESS_SCOPED_SECRET,
    signer: false,
    nowMs: () => FIXED_CLOCK_MS,
  });
  const limitlessSpec = makeSpec({
    venue: 'limitless',
    marketId: 'btc-up',
    outcomeId: '123456789',
    tickSize: '0.01',
    minOrderSize: '1',
    negRisk: false,
    exchangeContract: '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5',
    feeRateBps: 100,
  });
  const limitlessDirectOrder: DirectOrder = {
    id: 'l-direct-1',
    marketId: 'btc-up',
    outcomeId: '123456789',
    side: 'buy',
    price: 0.45,
    size: 10,
  };
  const limitlessDirectReq = limitlessDirect.signOrder(limitlessDirectOrder, limitlessSpec, 424242);
  const limitlessDirectParsed = limitlessDirect.parseOrder(
    makeVenueResponse(200, {
      order: {
        id: 'l-venue-1',
        status: 'MATCHED',
        maker: TEST_ADDRESS,
        tokenId: '123456789',
        side: 0,
      },
      makerMatches: [{ id: 'm-1', matchedSize: '10000000', fillPrice: '0.45' }],
    }),
    limitlessDirectOrder,
  );
  const limitlessDirectCancelReq = limitlessDirect.signCancel('l-venue-1');
  const limitlessDirectCancelParsed = limitlessDirect.parseCancel(
    makeVenueResponse(200, { message: 'Order canceled successfully' }),
    'l-venue-1',
  );
  limitlessDirect.close();

  const limitlessGolden = {
    hmacHeaders: buildLimitlessRequestHeaders({
      credentials: {
        scopedApiKey: LIMITLESS_SCOPED_KEY,
        scopedApiSecret: LIMITLESS_SCOPED_SECRET,
      },
      method: 'get',
      path: '/portfolio/positions',
      clock: () => FIXED_CLOCK_MS,
    }),
    order: rawLimitlessOrder,
    signed: signedLimitlessOrder,
    open: limitlessOpen,
    closed: limitlessClosed,
    directReq: limitlessDirectReq,
    directParsed: limitlessDirectParsed,
    directCancelReq: limitlessDirectCancelReq,
    directCancelParsed: limitlessDirectCancelParsed,
  };

  // 6. venue-accounts/predictfun.ts
  const pfUnsigned = makePredictfunUnsignedOrder();
  const pfMapping = {
    marketId: 42,
    isNegRisk: false,
    isYieldBearing: false,
    feeRateBps: 200,
    outcomes: [
      { onChainId: '555111', indexSet: 1, name: 'YES' },
      { onChainId: '555222', indexSet: 2, name: 'NO' },
    ],
  };
  const pfSigned = await signPredictfunServerOrder(
    pfUnsigned,
    WALLET_TYPED_DATA_SIGNER,
    {
      isBuy: true,
      price: '0.42',
      size: '10',
      owner: TEST_ADDRESS,
      outcome: '42',
      outcomeSide: 'YES',
      isPostOnly: true,
    },
    pfMapping,
  );
  const pfPayload = buildPredictfunOrderPayload(pfUnsigned, pfSigned.signature);
  const pfDirect = new PredictfunDirectAdapter({
    apiKey: 'pf-api-key',
    authToken: 'pf-jwt-token',
    address: TEST_ADDRESS,
    privateKeyHex: TEST_PRIVATE_KEY,
    nativeSigner: false,
    nowMs: () => FIXED_CLOCK_MS,
  });
  const pfSpec = makeSpec({
    venue: 'predictfun',
    marketId: '42',
    outcomeId: '555111',
    tickSize: '0.01',
    minOrderSize: '1',
    negRisk: true,
    exchangeContract: PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
    feeRateBps: 200,
  });
  const pfDirectOrder: DirectOrder = {
    id: 'pf-direct-1',
    marketId: '42',
    outcomeId: '555111',
    side: 'buy',
    price: 0.42,
    size: 10,
  };
  const pfDirectReq = pfDirect.signOrder(pfDirectOrder, pfSpec, 999);
  const pfDirectParsed = pfDirect.parseOrder(
    makeVenueResponse(200, {
      success: true,
      data: {
        orderId: 'pf-venue-1',
        status: 'filled',
        filledQuantity: '10',
        avgPrice: '0.42',
      },
    }),
    pfDirectOrder,
  );
  const pfDirectCancelParsed = pfDirect.parseCancel(
    makeVenueResponse(200, { success: false, status: 'open' }),
    'pf-venue-1',
  );
  pfDirect.close();

  const predictfunGolden = {
    signed: pfSigned,
    payload: pfPayload,
    directReq: pfDirectReq,
    directParsed: pfDirectParsed,
    directCancelParsed: pfDirectCancelParsed,
  };

  // 7. venue-accounts/hyperliquid.ts
  const hlFetch = fakeFetch(
    jsonResponse({
      crossMarginSummary: { accountValue: '100.50', totalMarginUsed: '12.25' },
      assetPositions: [
        { position: { coin: '#70', szi: '3', entryPx: '0.42', unrealizedPnl: '1.5' } },
        { position: { coin: '#71', szi: '0' } },
      ],
    }),
    jsonResponse({
      balances: [
        { coin: 'ETH', total: '0', hold: '0' },
        { coin: 'USDC', total: '20.50', hold: '1.25' },
      ],
    }),
    jsonResponse({
      balances: [
        { coin: 'HYPE', total: '5', hold: '0' },
        { coin: 'USDC', total: '1000000000000.000001', hold: '1000000000000' },
      ],
    }),
    jsonResponse({
      assetPositions: [
        { position: { coin: '#70', szi: '3', entryPx: '0.42', unrealizedPnl: '1.5' } },
      ],
    }),
    jsonResponse([
      {
        oid: 4242,
        coin: '#70',
        side: 'B',
        limitPx: '0.44',
        sz: '2',
        origSz: '5',
        timestamp: FIXED_CLOCK_MS,
      },
    ]),
  );
  const hlClient = new HyperliquidAccountClient({
    address: TEST_ADDRESS,
    fetchImpl: hlFetch.fn,
  });
  const hlBalance = await hlClient.fetchBalance();
  const hlSpotAvailable = await hlClient.fetchSpotUsdcAvailable();
  const hlPositions = await hlClient.fetchPositions();
  const hlOpenOrders = await hlClient.fetchOpenOrders();
  const hlDirect = new HyperliquidDirectAdapter({
    privateKey: TEST_PRIVATE_KEY,
    isMainnet: true,
    vaultAddress: DEPOSIT_WALLET,
    expiresAfterMs: 60_000,
    signer: false,
    nowMs: () => FIXED_CLOCK_MS,
  });
  const hlSpec = makeSpec({
    venue: 'hyperliquid',
    marketId: 'hl-outcome-7',
    outcomeId: '100000070',
    tickSize: '0.01',
    minOrderSize: '1',
    negRisk: false,
    exchangeContract: null,
    feeRateBps: 0,
  });
  const hlDirectOrder: DirectOrder = {
    id: 'hl-direct-1',
    marketId: 'hl-outcome-7',
    outcomeId: '100000070',
    side: 'buy',
    price: 0.44,
    size: 5,
  };
  const hlDirectReq = hlDirect.signOrder(hlDirectOrder, hlSpec, 1);
  const hlDirectParsed = hlDirect.parseOrder(
    makeVenueResponse(200, {
      status: 'ok',
      response: {
        type: 'order',
        data: {
          statuses: [{ resting: { oid: 88881 } }],
        },
      },
    }),
    hlDirectOrder,
  );
  const hlDirectCancelReq = hlDirect.signCancel('88881');
  const hlDirectCancelParsed = hlDirect.parseCancel(
    makeVenueResponse(200, {
      status: 'ok',
      response: {
        type: 'cancel',
        data: { statuses: ['success'] },
      },
    }),
    '88881',
  );
  hlDirect.close();

  const hyperliquidGolden = {
    approveAgent: buildApproveAgent({
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      agentAddress: OTHER_ADDRESS,
      agentName: 'agent1 valid_until 1760000000',
      nonce: FIXED_CLOCK_MS,
    }),
    sendAsset: buildSendAsset({
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      destination: OTHER_ADDRESS,
      sourceDex: 'spot',
      destinationDex: 'hip4',
      token: 'USDC:0x1',
      amount: '10.5',
      nonce: FIXED_CLOCK_MS,
    }),
    abstraction: buildUserSetAbstraction({
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      user: TEST_ADDRESS,
      abstraction: 'unifiedAccount',
      nonce: FIXED_CLOCK_MS,
    }),
    balance: hlBalance,
    spotAvailable: hlSpotAvailable,
    positions: hlPositions,
    openOrders: hlOpenOrders,
    directReq: hlDirectReq,
    directParsed: hlDirectParsed,
    directCancelReq: hlDirectCancelReq,
    directCancelParsed: hlDirectCancelParsed,
  };

  return {
    funding: fundingGolden,
    account: accountGolden,
    polymarket: polymarketGolden,
    kalshi: kalshiGolden,
    limitless: limitlessGolden,
    predictfun: predictfunGolden,
    hyperliquid: hyperliquidGolden,
  };
}

describe('SDK account, funding, and top-5 venue-accounts golden parity', () => {
  it('matches the pre-optimization SHA-256 golden digest bit-for-bit across all 7 modules', async () => {
    const snapshot = await computeSevenModuleGoldenSnapshot();
    const accountSnap = snapshot.account as { reportedObservations: unknown[] };
    const kalshiSnap = snapshot.kalshi as { observations: unknown[] };
    expect(accountSnap.reportedObservations.length).toBeGreaterThan(0);
    expect(kalshiSnap.observations.length).toBeGreaterThan(0);
    expect(sha256Hex(snapshot)).toBe(EXPECTED_GOLDEN_PARITY_SHA256);
  });
});

describe('Deterministic work-reduction proofs across all 7 modules', () => {
  it('funding/index.ts encodes ERC-20/onramp calldata without ethers Interface and resolves spenders in O(1)', () => {
    const http = new HttpClient({
      apiKey: 'pk_test',
      baseUrl: 'https://reads.example.test',
      fetchFn: async () => ok({}),
    });
    const funding = new FundingClient(http, async () => ok({}));
    const encodeSpy = jest.spyOn(Interface.prototype, 'encodeFunctionData');
    const findSpy = jest.spyOn(Array.prototype, 'find');
    const someSpy = jest.spyOn(Array.prototype, 'some');
    try {
      for (let i = 0; i < 20; i += 1) {
        funding.buildDepositTx({ venue: 'hyperliquid', amount: '10.5' });
        funding.buildCollateralWrapTxs({ amount: '25.5', to: TEST_ADDRESS });
        funding.buildDepositWalletFundingTx({ depositWallet: DEPOSIT_WALLET, amount: '5' });
        funding.buildApprovalTx({
          venue: 'predictfun',
          amount: '10',
          marketSpender: PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
        });
        funding.buildApprovalTx({
          venue: 'limitless',
          amount: '10',
          marketSpender: '0xe3E00BA3a9888d1DE4834269f62ac008b4BB5C47',
        });
      }
      expect(() => funding.buildApprovalTx({ venue: 'polymarket', amount: 'max' })).toThrow(
        PolymarketMaxPusdApprovalRequiredError,
      );
      expect(encodeSpy).not.toHaveBeenCalled();
      expect(findSpy).not.toHaveBeenCalled();
      expect(someSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
      findSpy.mockRestore();
      someSpy.mockRestore();
    }
  });

  it('account/index.ts avoids per-call array allocations in pathId and double currency scans on Smarkets fills', async () => {
    const hostedFetch = fakeFetch(
      jsonResponse({ success: true, data: [], nextCursor: null }),
      jsonResponse({ success: true, data: [], nextCursor: null }),
    );
    const http = new HttpClient({
      apiKey: 'pk_test',
      baseUrl: 'https://reads.example.test',
      fetchFn: hostedFetch.fn,
    });
    const recorder = new RecordingVolumeReporter();
    const smarketsActivity = Array.from({ length: 16 }, (_, idx) => ({
      seq: idx + 1,
      subseq: 0,
      source: 'order.execute.confirm',
      timestamp: '2026-07-18T00:00:00.000Z',
      market_id: 'mkt-1',
      contract_id: 'ctr-1',
      order_id: `ord-${idx}`,
      money_change: '-10.00',
      commission: '0.20',
      currency: 'GBP',
      price: 5000,
      side: 'buy',
      quantity: 100000,
    }));
    const localFetch = fakeFetch(
      jsonResponse({ token: 'smk-tok', stop: '2099-01-01T00:00:00Z' }),
      jsonResponse({ account_activity: smarketsActivity }),
    );
    const venueAccounts = createVenueAccountsClient({
      fetchImpl: localFetch.fn,
      venueCredentials: {
        smarkets: { email: 'trader@example.test', password: 'secret-password' },
      },
    });
    const account = new AccountClient(http, venueAccounts, {
      reporter: recorder,
      accountAlias: `acct_${'c3'.repeat(16)}`,
    });

    const includesSpy = jest.spyOn(Array.prototype, 'includes');
    try {
      await account.fetchBalances({ venue: 'polymarket', accountId: TEST_ADDRESS });
      await account.fetchPositions({ venue: 'polymarket', accountId: TEST_ADDRESS });
      expect(includesSpy).not.toHaveBeenCalled();
    } finally {
      includesSpy.mockRestore();
    }

    const regexTestSpy = jest.spyOn(RegExp.prototype, 'test');
    try {
      const fills = await account.fetchFills({ venue: 'smarkets', accountId: 'owner' });
      expect(fills.rows).toHaveLength(16);
      expect(recorder.observations).toHaveLength(16);
      // smarketsCurrency validates /^[A-Z]{3}$/ once per fill row (16), never twice (32).
      const gbpTests = regexTestSpy.mock.calls.filter((args) => args[0] === 'GBP');
      expect(gbpTests).toHaveLength(16);
    } finally {
      regexTestSpy.mockRestore();
    }
  });

  it('kalshi.ts skips redaction sorting on happy paths, sorts once per unmatched batch, and eliminates flatMap/split overhead', async () => {
    const recorder = new RecordingVolumeReporter();
    const unmatchedRows = Array.from({ length: 12 }, (_, idx) => ({
      order_id: `extra-${idx}`,
      client_order_id: `unknown-${idx}`,
      detail: `echo ${KALSHI_API_KEY} row ${idx}`,
      nested: { secretKey: KALSHI_API_KEY },
    }));
    const { fn } = fakeFetch(
      jsonResponse({
        orders: [
          {
            order_id: 'k-1',
            client_order_id: 'c-1',
            remaining_count: '5.00',
            ts_ms: FIXED_CLOCK_MS,
          },
        ],
      }),
      jsonResponse({
        orders: [
          {
            order_id: 'k-2',
            client_order_id: 'c-2',
            remaining_count: '5.00',
            ts_ms: FIXED_CLOCK_MS,
          },
          ...unmatchedRows,
        ],
      }),
      jsonResponse({
        fills: Array.from({ length: 10 }, (_, idx) => ({
          fill_id: `f-${idx}`,
          market_ticker: 'KXTEST',
          side: 'yes',
          action: 'buy',
          count_fp: '1.00',
          yes_price_dollars: '0.5000',
          created_time: '2026-07-18T00:00:00Z',
        })),
      }),
    );
    const kalshi = new KalshiAccountClient({
      credentials: { apiKeyId: KALSHI_API_KEY, privateKeyPem: KALSHI_ED25519_PEM },
      fetchImpl: fn,
      clock: () => FIXED_CLOCK_MS,
      volumeReporter: recorder,
      volumeAccountAlias: `acct_${'d4'.repeat(16)}`,
    });

    const sortSpy = jest.spyOn(Array.prototype, 'sort');
    const flatMapSpy = jest.spyOn(Array.prototype, 'flatMap');
    const splitSpy = jest.spyOn(String.prototype, 'split');
    try {
      // Happy-path batch with zero errors and zero unmatched entries: 0 redaction sorts & 0 splits.
      await kalshi.batchCreateOrders([
        {
          marketId: 'KXTEST',
          outcomeId: 'yes',
          side: 'buy',
          type: 'limit',
          amount: 5,
          price: 0.56,
          clientOrderId: 'c-1',
        },
      ]);
      expect(sortSpy).toHaveBeenCalledTimes(0);
      expect(splitSpy).not.toHaveBeenCalled();

      // Batch with 12 unmatched nested objects: redaction secret list sorted exactly once.
      const withUnmatched = await kalshi.batchCreateOrders([
        {
          marketId: 'KXTEST',
          outcomeId: 'yes',
          side: 'buy',
          type: 'limit',
          amount: 5,
          price: 0.56,
          clientOrderId: 'c-2',
        },
      ]);
      expect(sortSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(withUnmatched.unmatched)).not.toContain(KALSHI_API_KEY);

      splitSpy.mockClear();
      await kalshi.fetchFills({ limit: 10 });
      expect(flatMapSpy).not.toHaveBeenCalled();
      expect(splitSpy).not.toHaveBeenCalled();
    } finally {
      sortSpy.mockRestore();
      flatMapSpy.mockRestore();
      splitSpy.mockRestore();
    }
  });

  it('polymarket.ts avoids per-order TypedDataEncoder/sort/flatMap/filter rebuilds on hot paths', async () => {
    const unsigned = makePolymarketUnsignedOrder(false);
    const sig = await signPolymarketServerOrder(unsigned, WALLET_TYPED_DATA_SIGNER, TEST_ADDRESS);
    const adapter = new PolymarketDirectAdapter({
      address: TEST_ADDRESS,
      privateKeyHex: TEST_PRIVATE_KEY,
      apiKey: POLY_API_KEY,
      apiSecret: POLY_SECRET,
      apiPassphrase: POLY_PASSPHRASE,
      nativeSigner: false,
    });
    const spec = makeSpec({
      venue: 'polymarket',
      marketId: '520123',
      outcomeId: '987654321',
      tickSize: '0.01',
      minOrderSize: '1',
      negRisk: false,
      exchangeContract: POLYMARKET_CTF_EXCHANGE,
      feeRateBps: 0,
    });
    const order: DirectOrder = {
      id: 'pm-hot-1',
      marketId: '520123',
      outcomeId: '987654321',
      side: 'buy',
      price: 0.42,
      size: 10,
    };
    const { fn } = fakeFetch(
      jsonResponse({
        data: [
          { condition_id: '0x1', token_id: '1', current_size: '5', avg_price: '0.5' },
          { condition_id: '0x2', token_id: '2', current_size: '0', avg_price: '0.5' },
        ],
      }),
      jsonResponse({ canceled: ['ord-9'] }),
    );
    const client = new PolymarketAccountClient({
      fetchImpl: fn,
      clock: () => FIXED_CLOCK_MS,
      address: TEST_ADDRESS,
      apiKey: POLY_API_KEY,
      secret: POLY_SECRET,
      passphrase: POLY_PASSPHRASE,
    });

    const hashSpy = jest.spyOn(TypedDataEncoder, 'hash');
    const hashDomainSpy = jest.spyOn(TypedDataEncoder, 'hashDomain');
    const fromSpy = jest.spyOn(TypedDataEncoder, 'from');
    const sortSpy = jest.spyOn(Array.prototype, 'sort');
    const flatMapSpy = jest.spyOn(Array.prototype, 'flatMap');
    const filterSpy = jest.spyOn(Array.prototype, 'filter');
    try {
      for (let i = 0; i < 5; i += 1) {
        buildPolymarketOrderPayload(unsigned, sig.signature, POLY_API_KEY);
        polymarketDepositWalletSignatureSuffix(unsigned.order, unsigned.domain);
        adapter.signOrder(order, spec, 100 + i);
        detectPolymarketMaxPusdApprovalRequirement({
          token: 'pUSD',
          code: 'max_pusd_approval_required',
        });
      }
      await client.fetchPositions();
      await client.cancelOrder('ord-9', { address: TEST_ADDRESS });

      expect(hashSpy).not.toHaveBeenCalled();
      expect(hashDomainSpy).not.toHaveBeenCalled();
      expect(fromSpy).not.toHaveBeenCalled();
      expect(sortSpy).not.toHaveBeenCalled();
      expect(flatMapSpy).not.toHaveBeenCalled();
      expect(filterSpy).not.toHaveBeenCalled();
    } finally {
      hashSpy.mockRestore();
      hashDomainSpy.mockRestore();
      fromSpy.mockRestore();
      sortSpy.mockRestore();
      flatMapSpy.mockRestore();
      filterSpy.mockRestore();
      adapter.close();
    }
  });

  it('limitless.ts eliminates TypedDataEncoder rebuilds and scoped-secret base64 round-trips per order', async () => {
    const adapter = new LimitlessDirectAdapter({
      privateKey: TEST_PRIVATE_KEY,
      ownerId: 42,
      scopedApiKey: LIMITLESS_SCOPED_KEY,
      scopedApiSecret: LIMITLESS_SCOPED_SECRET,
      signer: false,
      nowMs: () => FIXED_CLOCK_MS,
    });
    const spec = makeSpec({
      venue: 'limitless',
      marketId: 'btc-up',
      outcomeId: '123456789',
      tickSize: '0.01',
      minOrderSize: '1',
      negRisk: false,
      exchangeContract: '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5',
      feeRateBps: 100,
    });
    const order: DirectOrder = {
      id: 'lm-hot-1',
      marketId: 'btc-up',
      outcomeId: '123456789',
      side: 'buy',
      price: 0.45,
      size: 10,
    };
    const rawOrder = buildLimitlessOrder({
      owner: TEST_ADDRESS,
      tokenId: '123456789',
      side: 'buy',
      amount: 10,
      price: 0.45,
      feeRateBps: 100,
      salt: 555,
      expiration: 0,
    });

    const hashSpy = jest.spyOn(TypedDataEncoder, 'hash');
    const bufToStringSpy = jest.spyOn(Buffer.prototype, 'toString');
    try {
      await signLimitlessOrder(TEST_PRIVATE_KEY, rawOrder);
      for (let i = 0; i < 5; i += 1) {
        adapter.signOrder(order, spec, 1000 + i);
        adapter.signCancel(`ord-${i}`);
      }
      expect(hashSpy).not.toHaveBeenCalled();
      const base64Encodes = bufToStringSpy.mock.calls.filter((args) => args[0] === 'base64');
      expect(base64Encodes).toHaveLength(0);
    } finally {
      hashSpy.mockRestore();
      bufToStringSpy.mockRestore();
      adapter.close();
    }
  });

  it('predictfun.ts avoids TypedDataEncoder/sort rebuilds and parses activity timestamps O(N) instead of O(N log N)', async () => {
    const unsigned = makePredictfunUnsignedOrder();
    const mapping = {
      marketId: 42,
      isNegRisk: false,
      isYieldBearing: false,
      feeRateBps: 200,
      outcomes: [
        { onChainId: '555111', indexSet: 1, name: 'YES' },
        { onChainId: '555222', indexSet: 2, name: 'NO' },
      ],
    };
    const sig = await signPredictfunServerOrder(
      unsigned,
      WALLET_TYPED_DATA_SIGNER,
      {
        isBuy: true,
        price: '0.42',
        size: '10',
        owner: TEST_ADDRESS,
        outcome: '42',
        outcomeSide: 'YES',
        isPostOnly: true,
      },
      mapping,
    );
    const adapter = new PredictfunDirectAdapter({
      apiKey: 'pf-api-key',
      authToken: 'pf-jwt',
      address: TEST_ADDRESS,
      privateKeyHex: TEST_PRIVATE_KEY,
      nativeSigner: false,
      nowMs: () => FIXED_CLOCK_MS,
    });
    const spec = makeSpec({
      venue: 'predictfun',
      marketId: '42',
      outcomeId: '555111',
      tickSize: '0.01',
      minOrderSize: '1',
      negRisk: false,
      exchangeContract: PREDICTFUN_CTF_EXCHANGE,
      feeRateBps: 200,
    });

    const hashSpy = jest.spyOn(TypedDataEncoder, 'hash');
    const sortSpy = jest.spyOn(Array.prototype, 'sort');
    try {
      for (let i = 0; i < 5; i += 1) {
        buildPredictfunOrderPayload(unsigned, sig.signature);
        adapter.signOrder(
          {
            id: `pf-hot-${i}`,
            marketId: '42',
            outcomeId: '555111',
            side: 'buy',
            price: 0.42,
            size: 10,
          },
          spec,
          2000 + i,
        );
      }
      expect(hashSpy).not.toHaveBeenCalled();
      expect(sortSpy).not.toHaveBeenCalled();
    } finally {
      hashSpy.mockRestore();
      sortSpy.mockRestore();
      adapter.close();
    }

    // O(N) Date.parse proof for fetchActivity sorting over 40 events.
    const eventCount = 40;
    const legacyEvents = Array.from({ length: eventCount }, (_, idx) => ({
      name: 'MATCH_SUCCESS',
      createdAt: new Date(FIXED_CLOCK_MS + ((idx * 7) % eventCount) * 1000).toISOString(),
      market: { id: 42 },
      outcome: { onChainId: '555111' },
      orderId: `ord-${idx}`,
      transactionHash: `0x${idx.toString(16).padStart(64, '0')}`,
      amountFilled: '10000000000000000000',
      priceExecuted: '450000000000000000',
      order: { quoteType: 'Bid', fee: { amount: '0' } },
      logIndex: idx,
    }));
    const { fn } = fakeFetch(
      jsonResponse({ success: true, data: { message: 'auth-msg' } }),
      jsonResponse({ success: true, data: { token: 'jwt-1' } }),
      jsonResponse({ success: true, cursor: null, data: legacyEvents }),
      jsonResponse({ success: true, cursor: null, data: [] }),
    );
    const client = new PredictfunAccountClient({
      credentials: { apiKey: 'pf-api-key', privateKey: TEST_PRIVATE_KEY },
      fetchImpl: fn,
    });
    const dateParseSpy = jest.spyOn(Date, 'parse');
    const flatMapSpy = jest.spyOn(Array.prototype, 'flatMap');
    try {
      const trades = await client.fetchMyTrades();
      expect(trades).toHaveLength(eventCount);
      // Pre-sorting parse calls Date.parse once per event (plus at most 1x inside normalizer),
      // never O(N log N) (~400+ calls for 40 items).
      expect(dateParseSpy.mock.calls.length).toBeLessThanOrEqual(eventCount * 2);
      expect(flatMapSpy).not.toHaveBeenCalled();
    } finally {
      dateParseSpy.mockRestore();
      flatMapSpy.mockRestore();
    }
  });

  it('hyperliquid.ts eliminates TypedDataEncoder rebuilds, flatMap/filter double passes, and balances array find scans', async () => {
    const adapter = new HyperliquidDirectAdapter({
      privateKey: TEST_PRIVATE_KEY,
      isMainnet: true,
      vaultAddress: DEPOSIT_WALLET,
      expiresAfterMs: 60_000,
      signer: false,
      nowMs: () => FIXED_CLOCK_MS,
    });
    const spec = makeSpec({
      venue: 'hyperliquid',
      marketId: 'hl-outcome-7',
      outcomeId: '100000070',
      tickSize: '0.01',
      minOrderSize: '1',
      negRisk: false,
      exchangeContract: null,
      feeRateBps: 0,
    });
    const { fn } = fakeFetch(
      jsonResponse({
        crossMarginSummary: { accountValue: '50', totalMarginUsed: '5' },
        assetPositions: [{ position: { coin: '#70', szi: '2', entryPx: '0.4' } }],
      }),
      jsonResponse({ balances: [{ coin: 'USDC', total: '20', hold: '1' }] }),
      jsonResponse({
        balances: [
          { coin: 'ETH', total: '1', hold: '0' },
          { coin: 'USDC', total: '20.5', hold: '0.5' },
        ],
      }),
      jsonResponse({
        assetPositions: [{ position: { coin: '#70', szi: '2', entryPx: '0.4' } }],
      }),
      jsonResponse([
        { oid: 1, coin: '#70', side: 'B', limitPx: '0.4', sz: '2', origSz: '2', timestamp: 1 },
      ]),
    );
    const client = new HyperliquidAccountClient({ address: TEST_ADDRESS, fetchImpl: fn });

    const hashSpy = jest.spyOn(TypedDataEncoder, 'hash');
    const flatMapSpy = jest.spyOn(Array.prototype, 'flatMap');
    const filterSpy = jest.spyOn(Array.prototype, 'filter');
    const findSpy = jest.spyOn(Array.prototype, 'find');
    try {
      for (let i = 0; i < 5; i += 1) {
        adapter.signOrder(
          {
            id: `hl-hot-${i}`,
            marketId: 'hl-outcome-7',
            outcomeId: '100000070',
            side: 'buy',
            price: 0.44,
            size: 5,
          },
          spec,
          1,
        );
      }
      await client.fetchBalance();
      expect(await client.fetchSpotUsdcAvailable()).toBe(20);
      await client.fetchPositions();
      await client.fetchOpenOrders();

      expect(hashSpy).not.toHaveBeenCalled();
      expect(flatMapSpy).not.toHaveBeenCalled();
      expect(filterSpy).not.toHaveBeenCalled();
      expect(findSpy).not.toHaveBeenCalled();
    } finally {
      hashSpy.mockRestore();
      flatMapSpy.mockRestore();
      filterSpy.mockRestore();
      findSpy.mockRestore();
      adapter.close();
    }
  });
});

describe('Boundary and fail-closed invariants across all 7 modules', () => {
  it('funding/index.ts rejects NaN, negative, zero, Unicode whitespace, and bad addresses fail-closed', () => {
    const http = new HttpClient({
      apiKey: 'pk_test',
      baseUrl: 'https://reads.example.test',
      fetchFn: async () => ok({}),
    });
    const funding = new FundingClient(http, async () => ok({}));

    for (const badAmount of ['0', '-5', 'NaN', '-Infinity', ' ', '\u00A0', '\u2003', '1.1234567']) {
      expect(() => funding.buildApprovalTx({ venue: 'polymarket', amount: badAmount })).toThrow(
        ValidationError,
      );
      expect(() => funding.buildDepositTx({ venue: 'hyperliquid', amount: badAmount })).toThrow(
        ValidationError,
      );
    }
    expect(() => funding.buildApprovalTx({ venue: 'polymarket', amount: 'Infinity' })).toThrow(
      PolymarketMaxPusdApprovalRequiredError,
    );
    expect(() => funding.buildDepositTx({ venue: 'hyperliquid', amount: 'Infinity' })).toThrow(
      ValidationError,
    );
    expect(() => funding.buildDepositTx({ venue: 'hyperliquid', amount: Number.NaN })).toThrow(
      ValidationError,
    );
    expect(() =>
      funding.buildDepositWalletFundingTx({ depositWallet: ZERO_ADDRESS, amount: '10' }),
    ).toThrow(ValidationError);
    expect(() =>
      funding.createPolymarketWithdrawalRequest({
        address: TEST_ADDRESS,
        toChainId: '42161',
        toTokenAddress: '\u3000',
        recipientAddr: OTHER_ADDRESS,
      }),
    ).toThrow(ValidationError);
    expect(() =>
      funding.createPolymarketWithdrawalRequest({
        address: TEST_ADDRESS,
        toChainId: '42161',
        toTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        recipientAddr: `${OTHER_ADDRESS}\u00A0`,
      }),
    ).toThrow(ValidationError);
    expect(() => funding.buildApprovalTx({ venue: 'unknown-venue', amount: '10' })).toThrow(
      NotSupportedError,
    );
  });

  it('account/index.ts rejects blank, Unicode-whitespace, dot-segment, NUL, and malformed hosted responses', async () => {
    const { fn } = fakeFetch(
      jsonResponse({ success: true, data: 'not-an-array' }),
      jsonResponse({ success: true, data: [], nextCursor: 12345 }),
    );
    const http = new HttpClient({
      apiKey: 'pk_test',
      baseUrl: 'https://reads.example.test',
      fetchFn: fn,
    });
    const account = new AccountClient(http);

    for (const badId of ['', '   ', '\t\n', '\u00A0', '\u2003', '\u3000', '.', '..', 'a\0b']) {
      await expect(
        account.fetchBalances({ venue: 'polymarket', accountId: badId }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    await expect(
      account.fetchBalances({ venue: 'polymarket', accountId: TEST_ADDRESS }),
    ).rejects.toBeInstanceOf(NetworkError);
    await expect(
      account.fetchPositions({ venue: 'polymarket', accountId: TEST_ADDRESS }),
    ).rejects.toBeInstanceOf(NetworkError);
  });

  it('kalshi.ts redacts API keys, PEM keys, and auth headers on error and unmatched batch echoes and rejects bad amounts', async () => {
    const escapedPem = KALSHI_ED25519_PEM.replace(/\n/g, '\\n');
    const { fn } = fakeFetch(
      jsonResponse(
        {
          code: KALSHI_API_KEY,
          message: `leaked ${KALSHI_API_KEY} and ${escapedPem} and KALSHI-ACCESS-SIGNATURE: sig-leak`,
          details: `raw ${KALSHI_ED25519_PEM}`,
        },
        { status: 400 },
      ),
    );
    const kalshi = new KalshiAccountClient({
      credentials: { apiKeyId: KALSHI_API_KEY, privateKeyPem: KALSHI_ED25519_PEM },
      fetchImpl: fn,
      clock: () => FIXED_CLOCK_MS,
    });

    let caughtError: unknown;
    try {
      await kalshi.createOrder({
        marketId: 'KXTEST',
        outcomeId: 'yes',
        side: 'buy',
        type: 'limit',
        amount: 5,
        price: 0.5,
        clientOrderId: 'redact-test-1',
      });
    } catch (err) {
      caughtError = err;
    }
    expect(caughtError).toBeInstanceOf(PredictefyError);
    const serialized = JSON.stringify(caughtError);
    expect(serialized).not.toContain(KALSHI_API_KEY);
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
    expect(serialized).not.toContain('sig-leak');

    for (const badPrice of [Number.NaN, Number.POSITIVE_INFINITY, 0, -0.5, 1, 0.1234567]) {
      await expect(
        kalshi.createOrder({
          marketId: 'KXTEST',
          outcomeId: 'yes',
          side: 'buy',
          type: 'limit',
          amount: 1,
          price: badPrice,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    for (const badAmount of [Number.NaN, Number.NEGATIVE_INFINITY, 0, -1, 0.001]) {
      await expect(
        kalshi.createOrder({
          marketId: 'KXTEST',
          outcomeId: 'yes',
          side: 'buy',
          type: 'limit',
          amount: badAmount,
          price: 0.5,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it('polymarket.ts fails closed on malformed balance/order payloads, Unicode whitespace filters, and duplicate-key JSON', async () => {
    const { fn } = fakeFetch(
      jsonResponse({ data: null }),
      jsonResponse({ data: [{ condition_id: '0x1', token_id: '1', current_size: 'NaN' }] }),
    );
    const client = new PolymarketAccountClient({
      fetchImpl: fn,
      clock: () => FIXED_CLOCK_MS,
      address: TEST_ADDRESS,
      apiKey: POLY_API_KEY,
      secret: POLY_SECRET,
      passphrase: POLY_PASSPHRASE,
    });
    await expect(client.fetchBalance()).rejects.toBeInstanceOf(NetworkError);
    await expect(client.fetchPositions()).resolves.toEqual([]);
    await expect(
      client.fetchOpenOrders(
        { address: TEST_ADDRESS },
        { assetId: 'tok-1', marketId: '\u00A0\u3000' },
      ),
    ).rejects.toBeInstanceOf(ValidationError);

    // Duplicate-key JSON trying to hide an orderID behind trailing null must fail closed.
    const adapter = new PolymarketDirectAdapter({
      address: TEST_ADDRESS,
      privateKeyHex: TEST_PRIVATE_KEY,
      apiKey: POLY_API_KEY,
      apiSecret: POLY_SECRET,
      apiPassphrase: POLY_PASSPHRASE,
      nativeSigner: false,
    });
    try {
      let dupKeyError: unknown;
      try {
        adapter.parseOrder(
          makeVenueResponse(
            400,
            '{"orderID":"live-1","orderID":null,"code":"max_pusd_approval_required","token":"pUSD"}',
          ),
        );
      } catch (err) {
        dupKeyError = err;
      }
      expect(dupKeyError).toBeInstanceOf(Error);
      expect(dupKeyError).not.toBeInstanceOf(PolymarketMaxPusdApprovalRequiredError);
    } finally {
      adapter.close();
    }
  });

  it('limitless.ts fails closed on Unicode-whitespace slugs, NaN/zero/negative orders, and sparse makerMatches', async () => {
    const client = new LimitlessAccountClient({
      credentials: { scopedApiKey: LIMITLESS_SCOPED_KEY, scopedApiSecret: LIMITLESS_SCOPED_SECRET },
      fetchImpl: async () => jsonResponse({ orders: [] }),
    });
    for (const blankSlug of ['', '   ', '\u00A0', '\u2003', '\u3000']) {
      await expect(client.fetchOpenOrders(blankSlug)).rejects.toBeInstanceOf(NotSupportedError);
    }
    for (const badPrice of [Number.NaN, 0, -0.1, 1, Number.POSITIVE_INFINITY]) {
      expect(() =>
        buildLimitlessOrder({
          owner: TEST_ADDRESS,
          tokenId: '12345',
          side: 'buy',
          amount: 10,
          price: badPrice,
          feeRateBps: 100,
          salt: 1,
          expiration: 0,
        }),
      ).toThrow(ValidationError);
    }

    const adapter = new LimitlessDirectAdapter({
      privateKey: TEST_PRIVATE_KEY,
      ownerId: 1,
      apiKey: 'lmts-api-key',
      signer: false,
    });
    try {
      const sparse: unknown[] = new Array(1);
      expect(() =>
        adapter.parseOrder(
          makeVenueResponse(200, {
            order: { id: 'o-1', status: 'MATCHED' },
            makerMatches: sparse,
          }),
        ),
      ).toThrow();
    } finally {
      adapter.close();
    }
  });

  it('predictfun.ts fails closed on malformed order envelopes, Unicode whitespace orderHash, and NaN/zero amounts', async () => {
    const client = new PredictfunAccountClient({
      credentials: { apiKey: 'pf-api-key', privateKey: TEST_PRIVATE_KEY },
      fetchImpl: async () => jsonResponse({ success: false }),
    });
    for (const blankHash of ['', '   ', '\u00A0', '\u2003', '\u3000']) {
      await expect(client.fetchOrder(blankHash)).rejects.toBeInstanceOf(ValidationError);
    }
    const unsigned = makePredictfunUnsignedOrder();
    expect(() =>
      buildPredictfunOrderPayload(
        { ...unsigned, order: { ...unsigned.order, extraKey: 'bad' } },
        `0x${'ab'.repeat(65)}`,
      ),
    ).toThrow(ValidationError);

    const adapter = new PredictfunDirectAdapter({
      apiKey: 'pf-api-key',
      authToken: 'pf-jwt',
      address: TEST_ADDRESS,
      privateKeyHex: TEST_PRIVATE_KEY,
      nativeSigner: false,
    });
    const spec = makeSpec({
      venue: 'predictfun',
      marketId: '42',
      outcomeId: '555111',
      tickSize: '0.01',
      minOrderSize: '1',
      negRisk: false,
      exchangeContract: PREDICTFUN_CTF_EXCHANGE,
      feeRateBps: 200,
    });
    try {
      for (const badSize of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
        expect(() =>
          adapter.signOrder(
            {
              id: 'pf-bad-1',
              marketId: '42',
              outcomeId: '555111',
              side: 'buy',
              price: 0.42,
              size: badSize,
            },
            spec,
            1,
          ),
        ).toThrow();
      }
    } finally {
      adapter.close();
    }
  });

  it('hyperliquid.ts fails closed on malformed spot balances, NaN/negative/zero inputs, and sparse status receipts', async () => {
    const { fn } = fakeFetch(
      jsonResponse({ balances: [{ coin: 'USDC', total: '10', hold: '11' }] }),
      jsonResponse({ balances: [{ coin: 'USDC', total: '\u00A010', hold: '0' }] }),
      jsonResponse({ balances: 'not-array' }),
    );
    const client = new HyperliquidAccountClient({ address: TEST_ADDRESS, fetchImpl: fn });
    await expect(client.fetchSpotUsdcAvailable()).rejects.toBeInstanceOf(PredictefyError);
    await expect(client.fetchSpotUsdcAvailable()).rejects.toBeInstanceOf(PredictefyError);
    await expect(client.fetchSpotUsdcAvailable()).rejects.toBeInstanceOf(PredictefyError);

    expect(() =>
      buildSendAsset({
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0xa4b1',
        destination: OTHER_ADDRESS,
        sourceDex: 'spot',
        destinationDex: 'hip4',
        token: '\u00A0USDC:0x1',
        amount: '1',
        nonce: 1,
      }),
    ).toThrow(ValidationError);

    const adapter = new HyperliquidDirectAdapter({
      privateKey: TEST_PRIVATE_KEY,
      signer: false,
      nowMs: () => FIXED_CLOCK_MS,
    });
    const spec = makeSpec({
      venue: 'hyperliquid',
      marketId: 'hl-outcome-7',
      outcomeId: '100000070',
      tickSize: '0.01',
      minOrderSize: '1',
      negRisk: false,
      exchangeContract: null,
      feeRateBps: 0,
    });
    try {
      for (const badPrice of [Number.NaN, 0, -0.5, Number.POSITIVE_INFINITY]) {
        expect(() =>
          adapter.signOrder(
            {
              id: 'hl-bad-1',
              marketId: 'hl-outcome-7',
              outcomeId: '100000070',
              side: 'buy',
              price: badPrice,
              size: 1,
            },
            spec,
            1,
          ),
        ).toThrow();
      }
      expect(() =>
        adapter.parseOrder(
          makeVenueResponse(200, {
            status: 'ok',
            response: { type: 'order', data: { statuses: [] } },
          }),
        ),
      ).toThrow();
    } finally {
      adapter.close();
    }
  });
});

describe('Credential rotation cache invalidation and Polymarket TOCTOU safety', () => {
  it('LimitlessAccountClient invalidates cached wallet on privateKey rotation and preserves maker-address checks', async () => {
    const secondPrivateKey = `0x${'22'.repeat(32)}`;
    const secondAddress = new Wallet(secondPrivateKey).address;
    expect(secondAddress.toLowerCase()).not.toBe(TEST_ADDRESS.toLowerCase());

    const credentials: {
      privateKey: string;
      apiKey: string;
      walletAddress?: string;
    } = {
      privateKey: TEST_PRIVATE_KEY,
      apiKey: 'lmts-api-key',
    };
    const postedBodies: Array<{ order: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/markets/btc-up')) {
        return jsonResponse({
          tradeType: 'clob',
          marketType: 'single',
          metadata: { fee: true },
          venue: { exchange: '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5', adapter: null },
          expired: false,
          status: 'FUNDED',
          tokens: { yes: '123456789', no: '987654321' },
        });
      }
      if (url.includes('/profiles/public/')) {
        return jsonResponse({ id: 101, effectiveFeeRateBps: 100 });
      }
      if (url.endsWith('/orders') && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as { order: Record<string, unknown> };
        postedBodies.push(parsed);
        return jsonResponse({
          order: {
            id: `lm-ord-${postedBodies.length}`,
            status: 'LIVE',
            maker: parsed.order.maker,
            tokenId: parsed.order.tokenId,
            side: parsed.order.side,
            signature: parsed.order.signature,
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new LimitlessAccountClient({
      credentials,
      fetchImpl,
      clock: () => FIXED_CLOCK_MS,
      salt: () => 424242,
    });

    await client.createOrder({
      marketId: 'btc-up',
      outcomeId: '123456789',
      side: 'buy',
      type: 'limit',
      amount: 10,
      price: 0.45,
    });

    // Rotate the private key in place on the retained credentials object.
    credentials.privateKey = secondPrivateKey;

    await client.createOrder({
      marketId: 'btc-up',
      outcomeId: '123456789',
      side: 'buy',
      type: 'limit',
      amount: 10,
      price: 0.45,
    });

    expect(postedBodies).toHaveLength(2);
    const firstOrder = postedBodies[0]!.order;
    const secondOrder = postedBodies[1]!.order;
    expect(firstOrder.maker).toBe(TEST_ADDRESS);
    expect(firstOrder.signer).toBe(TEST_ADDRESS);
    expect(secondOrder.maker).toBe(secondAddress);
    expect(secondOrder.signer).toBe(secondAddress);

    const expectedFirst = await signLimitlessOrder(
      TEST_PRIVATE_KEY,
      buildLimitlessOrder({
        owner: TEST_ADDRESS,
        tokenId: '123456789',
        side: 'buy',
        amount: 10,
        price: 0.45,
        feeRateBps: 100,
        salt: 424242,
        expiration: 0,
      }),
    );
    const expectedSecond = await signLimitlessOrder(
      secondPrivateKey,
      buildLimitlessOrder({
        owner: secondAddress,
        tokenId: '123456789',
        side: 'buy',
        amount: 10,
        price: 0.45,
        feeRateBps: 100,
        salt: 424242,
        expiration: 0,
      }),
    );
    expect(firstOrder.signature).toBe(expectedFirst.signature);
    expect(secondOrder.signature).toBe(expectedSecond.signature);
    expect(secondOrder.signature).not.toBe(firstOrder.signature);

    // Maker-address mismatch check must still reject against the rotated key.
    credentials.walletAddress = TEST_ADDRESS;
    await expect(
      client.createOrder({
        marketId: 'btc-up',
        outcomeId: '123456789',
        side: 'buy',
        type: 'limit',
        amount: 10,
        price: 0.45,
      }),
    ).rejects.toBeInstanceOf(NotSupportedError);

    // Rotating to an invalid private key must invalidate the cache and fail closed.
    credentials.walletAddress = undefined;
    credentials.privateKey = 'not-a-valid-hex-key';
    await expect(
      client.createOrder({
        marketId: 'btc-up',
        outcomeId: '123456789',
        side: 'buy',
        type: 'limit',
        amount: 10,
        price: 0.45,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('LimitlessAccountClient invalidates cached decoded HMAC secret on scopedApiSecret rotation', async () => {
    const rotatedSecret = Buffer.from('rotated-limitless-secret-32-byte').toString('base64');
    const credentials = {
      scopedApiKey: LIMITLESS_SCOPED_KEY,
      scopedApiSecret: LIMITLESS_SCOPED_SECRET,
    };
    const seenSignatures: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenSignatures.push(headers.get('lmts-signature') ?? '');
      return jsonResponse({ positions: [] });
    };

    const client = new LimitlessAccountClient({
      credentials,
      fetchImpl,
      clock: () => FIXED_CLOCK_MS,
    });

    await client.fetchPositions();
    credentials.scopedApiSecret = rotatedSecret;
    await client.fetchPositions();

    const expectedFirst = buildLimitlessRequestHeaders({
      credentials: {
        scopedApiKey: LIMITLESS_SCOPED_KEY,
        scopedApiSecret: LIMITLESS_SCOPED_SECRET,
      },
      method: 'GET',
      path: '/portfolio/positions',
      clock: () => FIXED_CLOCK_MS,
    })['lmts-signature'];
    const expectedSecond = buildLimitlessRequestHeaders({
      credentials: {
        scopedApiKey: LIMITLESS_SCOPED_KEY,
        scopedApiSecret: rotatedSecret,
      },
      method: 'GET',
      path: '/portfolio/positions',
      clock: () => FIXED_CLOCK_MS,
    })['lmts-signature'];

    expect(seenSignatures).toHaveLength(2);
    expect(seenSignatures[0]).toBe(expectedFirst);
    expect(seenSignatures[1]).toBe(expectedSecond);
    expect(seenSignatures[1]).not.toBe(seenSignatures[0]);
  });

  it('KalshiAccountClient invalidates cached RSA KeyObject and normalized PEM on privateKeyPem rotation', async () => {
    const keyPairA = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyPairB = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pemA = keyPairA.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const pemB = keyPairB.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

    const credentials = {
      apiKeyId: KALSHI_API_KEY,
      privateKeyPem: pemA,
    };
    const seenHeaders: Array<{ sig: string; ts: string }> = [];
    let callIndex = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      callIndex += 1;
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        sig: headers.get('KALSHI-ACCESS-SIGNATURE') ?? '',
        ts: headers.get('KALSHI-ACCESS-TIMESTAMP') ?? '',
      });
      if (callIndex === 3) {
        return jsonResponse(
          { code: 'bad_request', message: `leaked ${pemB.replace(/\n/g, '\\n')}` },
          { status: 400 },
        );
      }
      return jsonResponse({ balance: 1000, portfolio_value: 0 });
    };

    const client = new KalshiAccountClient({
      credentials,
      fetchImpl,
      clock: () => FIXED_CLOCK_MS,
    });

    await client.fetchBalance();
    // Rotate RSA key in place on the retained credentials object.
    credentials.privateKeyPem = pemB;
    await client.fetchBalance();

    expect(seenHeaders).toHaveLength(2);
    const payloadA = Buffer.from(`${seenHeaders[0]!.ts}GET/trade-api/v2/portfolio/balance`, 'utf8');
    const payloadB = Buffer.from(`${seenHeaders[1]!.ts}GET/trade-api/v2/portfolio/balance`, 'utf8');
    const pssOpts = {
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    };
    const sigA = Buffer.from(seenHeaders[0]!.sig, 'base64');
    const sigB = Buffer.from(seenHeaders[1]!.sig, 'base64');

    expect(verify('sha256', payloadA, { key: keyPairA.publicKey, ...pssOpts }, sigA)).toBe(true);
    expect(verify('sha256', payloadA, { key: keyPairB.publicKey, ...pssOpts }, sigA)).toBe(false);
    expect(verify('sha256', payloadB, { key: keyPairB.publicKey, ...pssOpts }, sigB)).toBe(true);
    expect(verify('sha256', payloadB, { key: keyPairA.publicKey, ...pssOpts }, sigB)).toBe(false);

    // Error redaction must also invalidate cached normalized PEM and scrub the rotated key.
    let errAfterRotate: unknown;
    try {
      await client.fetchBalance();
    } catch (err) {
      errAfterRotate = err;
    }
    expect(errAfterRotate).toBeInstanceOf(PredictefyError);
    expect(JSON.stringify(errAfterRotate)).not.toContain('BEGIN PRIVATE KEY');
  });

  it('PolymarketDirectAdapter.signOrder reads spec.negRisk once and derives domainHash from validated verifyingContract', () => {
    const adapter = new PolymarketDirectAdapter({
      address: TEST_ADDRESS,
      privateKeyHex: TEST_PRIVATE_KEY,
      apiKey: POLY_API_KEY,
      apiSecret: POLY_SECRET,
      apiPassphrase: POLY_PASSPHRASE,
      nativeSigner: false,
    });
    const order: DirectOrder = {
      id: 'pm-toctou-1',
      marketId: '520123',
      outcomeId: '987654321',
      side: 'buy',
      price: 0.42,
      size: 10,
    };
    const plainSpec = makeSpec({
      venue: 'polymarket',
      marketId: '520123',
      outcomeId: '987654321',
      tickSize: '0.01',
      minOrderSize: '1',
      negRisk: false,
      exchangeContract: POLYMARKET_CTF_EXCHANGE,
      feeRateBps: 0,
    });
    let negRiskReads = 0;
    const toctouSpec: MarketExecutionSpec = {
      ...plainSpec,
      get negRisk() {
        negRiskReads += 1;
        return negRiskReads > 1;
      },
    };
    const dateNowSpy = jest.spyOn(Date, 'now').mockReturnValue(FIXED_CLOCK_MS);
    try {
      const expected = adapter.signOrder(order, plainSpec, 777);
      const actual = adapter.signOrder(order, toctouSpec, 777);
      expect(negRiskReads).toBe(1);
      expect(actual).toEqual(expected);
    } finally {
      dateNowSpy.mockRestore();
      adapter.close();
    }
  });
});
