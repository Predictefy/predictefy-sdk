import {
  TypedDataEncoder,
  Wallet,
  getAddress,
  isAddress,
  parseUnits,
  verifyTypedData,
} from 'ethers';
import {
  DirectExecutionOutcomeUnknownError,
  NetworkError,
  NotSupportedError,
  PredictefyError,
  ValidationError,
} from '../errors.js';
import { normalizePredictfunOrder } from '../account/normalize-predictfun.js';
import type { AccountOpenOrderRow } from '../account/types.js';
import type {
  ClobOrderSignature,
  ClobTypedDataSigner,
  ExecAckOrderParams,
  ExecClobBuildOrderParams,
  ExecReservationDTO,
  ExecReserveOrderParams,
  ExecutionDTO,
} from '../types.js';
import type { PredictfunVenueCredentials } from './types.js';
import { equalCanonicalJson } from './canonical-json.js';
import { parseIntentDecimal, respectsLimit } from './lossless-decimal.js';
import { buildQuery, resolveFetch } from './shared.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

/** Fixed venue origin from the official predict.fun SDK and API documentation. */
export const PREDICTFUN_API_URL = 'https://api.predict.fun';

export const PREDICTFUN_CHAIN_ID = 56;
const PREDICTFUN_SERVER_BUILD_VERSION = 1;
/** Version 2 is the server-built MARKET artifact (server-derived amounts and a 5-minute expiry). */
const PREDICTFUN_MARKET_SERVER_BUILD_VERSION = 2;
const PREDICTFUN_MAX_SLIPPAGE_BPS = 10_000;
const PREDICTFUN_DOMAIN_NAME = 'predict.fun CTF Exchange';
const PREDICTFUN_DOMAIN_VERSION = '1';
const PREDICTFUN_PRIMARY_TYPE = 'Order';
const PREDICTFUN_AUTH_MESSAGE_PATH = '/v1/auth/message';
const PREDICTFUN_AUTH_PATH = '/v1/auth';
const PREDICTFUN_MARKET_PATH = '/v1/markets';
const PREDICTFUN_ORDER_PATH = '/v1/orders';
const PREDICTFUN_DEFAULT_EXPIRATION = 4_102_444_800;
const ORDER_PAGE_SIZE = 100;
const ORDER_MAX_PAGES = 10;
const ORDER_MAX_ROWS = ORDER_PAGE_SIZE * ORDER_MAX_PAGES;
/** Default LRU cap for cached market token mappings, so long-lived clients stay bounded. */
const MAX_MARKET_TOKEN_MAPPINGS = 1_000;
const UINT_RE = /^(0|[1-9]\d*)$/;
const DIGEST_RE = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const UINT256_LIMIT = 1n << 256n;
const ONE_ETHER = 1_000_000_000_000_000_000n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const PRE_SEND_NETWORK_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const definitiveOutcomeErrors = new WeakSet<NetworkError>();

/** Verified BNB Chain exchanges from @predictdotfun/sdk 1.3.8. */
export const PREDICTFUN_CTF_EXCHANGE = getAddress('0x8BC070BEdAB741406F4B1Eb65A72bee27894B689');
export const PREDICTFUN_NEG_RISK_CTF_EXCHANGE = getAddress(
  '0x365fb81bd4A24D6303cd2F19c349dE6894D8d58A',
);
export const PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE = getAddress(
  '0x6bEb5a40C032AFc305961162d8204CDA16DECFa5',
);
export const PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE = getAddress(
  '0x8A289d458f5a134bA40015085A8F50Ffb681B41d',
);
export const PREDICTFUN_KNOWN_EXCHANGES = [
  PREDICTFUN_CTF_EXCHANGE,
  PREDICTFUN_NEG_RISK_CTF_EXCHANGE,
  PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE,
  PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE,
] as const;
export const PREDICTFUN_USDT_BSC = getAddress('0x55d398326f99059fF775485246999027B3197955');

const PREDICTFUN_BUILD_KEYS = new Set([
  'idempotencyKey',
  'intent',
  'outcome',
  'asset',
  'outcomeSide',
  'isBuy',
  'price',
  'size',
  'owner',
  'signatureType',
  'expiresAt',
  'taker',
  // MARKET capability (available when the deployment enables it).
  'strategy',
  'value',
  'slippageBps',
  'isFillOrKill',
  'isPostOnly',
]);

/** Canonical EIP-712 Order type from @predictdotfun/sdk 1.3.8. */
export const PREDICTFUN_ORDER_TYPES = {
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
} as const;

export const PREDICTFUN_EIP712_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
  ...PREDICTFUN_ORDER_TYPES,
} as const;

type EthersTypedDataTypes = Record<string, Array<{ name: string; type: string }>>;
const ETHERS_PREDICTFUN_ORDER_TYPES = PREDICTFUN_ORDER_TYPES as unknown as EthersTypedDataTypes;

interface PredictfunServerOrder {
  salt: string;
  maker: string;
  signer: string;
  taker: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  expiration: string;
  nonce: string;
  feeRateBps: string;
  side: '0' | '1';
  signatureType: '0';
}

interface ParsedPredictfunServerOrder {
  order: PredictfunServerOrder;
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: string;
  };
  message: Record<string, unknown>;
  marketId: number;
  pricePerShare: string;
  strategy: 'LIMIT' | 'MARKET';
  slippageBps?: string;
  isFillOrKill?: boolean;
  isPostOnly?: boolean;
  isMinAmountOut?: false;
}

interface PredictfunEnvelope<T> {
  success?: boolean;
  cursor?: unknown;
  data?: T;
}

interface PredictfunAuthMessage {
  message?: unknown;
}

interface PredictfunAuthToken {
  token?: unknown;
}

export interface PredictfunContractOrder extends Record<string, unknown> {
  hash?: string;
  tokenId?: string;
  makerAmount?: string;
  takerAmount?: string;
  side?: number;
}

export interface PredictfunOrderData extends Record<string, unknown> {
  order?: PredictfunContractOrder;
  id?: string;
  marketId?: number | string;
  amount?: string;
  amountFilled?: string;
  strategy?: string;
  status?: string;
}

/** Exact plain fields accepted by the hosted predict.fun server builder. */
export interface PredictfunDirectCreateOrderParams {
  idempotencyKey?: string;
  intent?: 'order';
  asset?: string | number;
  outcome?: string | number;
  outcomeSide?: 'YES' | 'NO';
  isBuy: boolean;
  /** LIMIT only. Omit it on a MARKET order, which is priced from the venue's book. */
  price?: number | string;
  /** LIMIT: shares. MARKET: requested shares; omit when sizing a BUY by `value`. */
  size?: number | string;
  /** MARKET BUY only: the most collateral to spend. */
  value?: number | string;
  /** LIMIT (default) or MARKET. MARKET is available when the deployment enables it. */
  strategy?: 'LIMIT' | 'MARKET';
  /** MARKET only: slippage tolerance, 0..10000 basis points. Required for MARKET. */
  slippageBps?: number | string;
  /** MARKET only: fill-or-kill instead of the default fill-and-kill. */
  isFillOrKill?: boolean;
  /** LIMIT only: rest without taking liquidity. */
  isPostOnly?: boolean;
  /** EOA maker and EIP-712 signer. The hosted service also accepts Predict smart-wallet owners
   *  (signatureType 0 with EIP-1271); this client-side signer remains EOA-only. */
  owner: string;
  signatureType?: 0;
  /** LIMIT only. MARKET orders always expire five minutes after build at the venue. */
  expiresAt?: number | string;
  taker?: string;
}

export interface PredictfunDirectOrderSubmission {
  executionId?: string;
  orderId: string;
  orderHash: string;
  status: string;
  raw: unknown;
  acknowledged: boolean;
  acknowledgmentError?: string;
}

export interface PredictfunMarketOutcomeMapping {
  onChainId: string;
  indexSet: number;
  name: string;
}

export interface PredictfunMarketTokenMapping {
  readonly marketId: number;
  readonly isNegRisk: boolean;
  readonly isYieldBearing: boolean;
  readonly feeRateBps: number;
  readonly outcomes: readonly PredictfunMarketOutcomeMapping[];
}

export type PredictfunMarketTokenMappingResolver = (
  marketId: number,
) => Promise<PredictfunMarketTokenMapping>;

export type PredictfunBuildOrder = (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;

function unsupported(verb: string, reason: string): NotSupportedError {
  return new NotSupportedError({
    status: 0,
    code: 'NOT_SUPPORTED',
    message: `predict.fun ${verb} is not supported by this local owner-orders path: ${reason}`,
    retryable: false,
    exchange: 'predictfun',
  });
}

function invalidServerOrder(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_CLOB_UNSIGNED_PAYLOAD',
    message: `Predict.fun server-built order ${message}`,
    retryable: false,
    exchange: 'predictfun',
  });
}

function invalidResponse(message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message,
    retryable: false,
    exchange: 'predictfun',
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function systemErrorCode(error: unknown): string | null {
  const direct = asRecord(error);
  if (typeof direct?.code === 'string') return direct.code;
  const cause = asRecord(direct?.cause);
  return typeof cause?.code === 'string' ? cause.code : null;
}

function apiNetworkError(cause: unknown): NetworkError {
  const error = new NetworkError({
    status: 0,
    code: 'VENUE_NETWORK_ERROR',
    message: 'predict.fun API request failed',
    retryable: true,
    exchange: 'predictfun',
  });
  const code = systemErrorCode(cause);
  if (code && PRE_SEND_NETWORK_CODES.has(code)) definitiveOutcomeErrors.add(error);
  return error;
}

/** A failed signed POST may already be a live order. Only a definitive pre-send or 4xx is safe. */
function outcomeUnknown(
  error: unknown,
  executionId: string,
  clientOrderId: string,
): DirectExecutionOutcomeUnknownError | null {
  const ambiguous =
    (error instanceof NetworkError && error.status === 0 && !definitiveOutcomeErrors.has(error)) ||
    (error instanceof PredictefyError && error.status >= 500);
  if (!ambiguous) return null;
  const cause = error instanceof Error ? error.message : String(error);
  return new DirectExecutionOutcomeUnknownError({
    status: 0,
    code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
    message:
      `predict.fun did not confirm the outcome of this order (${cause}). It may already have ` +
      `reached the venue, so this call must not be retried blindly — reconcile open orders and ` +
      `fill history for client order id ${clientOrderId} first.`,
    retryable: false,
    exchange: 'predictfun',
    executionId,
    clientOrderId,
  });
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function requiredUint(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UINT_RE.test(value) || BigInt(value) >= UINT256_LIMIT) {
    throw invalidServerOrder(`has invalid ${field}`);
  }
  return value;
}

function requiredCanonicalAddress(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isAddress(value)) {
    throw invalidServerOrder(`has invalid ${field}`);
  }
  let canonical: string;
  try {
    canonical = getAddress(value);
  } catch {
    throw invalidServerOrder(`has invalid ${field}`);
  }
  if (canonical !== value) throw invalidServerOrder(`has non-canonical ${field}`);
  return canonical;
}

function requiredDigest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DIGEST_RE.test(value)) {
    throw invalidServerOrder(`has invalid ${field}`);
  }
  return value;
}

function orderMessage(order: PredictfunServerOrder): Record<string, unknown> {
  return {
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
    side: Number(order.side),
    signatureType: Number(order.signatureType),
  };
}

/** Independently reconstruct the complete hosted artifact before a wallet can see it. */
function parsePredictfunServerOrder(unsigned: unknown): ParsedPredictfunServerOrder {
  const payload = asRecord(unsigned);
  if (!payload) throw invalidServerOrder('must be an object');
  if (payload.venue !== 'predictfun') throw invalidServerOrder('must declare venue predictfun');
  const buildVersion = payload.buildVersion;
  if (
    buildVersion !== PREDICTFUN_SERVER_BUILD_VERSION &&
    buildVersion !== PREDICTFUN_MARKET_SERVER_BUILD_VERSION
  ) {
    throw invalidServerOrder(
      `must use buildVersion ${PREDICTFUN_SERVER_BUILD_VERSION} or ${PREDICTFUN_MARKET_SERVER_BUILD_VERSION}`,
    );
  }
  if (payload.primaryType !== PREDICTFUN_PRIMARY_TYPE) {
    throw invalidServerOrder(`must use primaryType ${PREDICTFUN_PRIMARY_TYPE}`);
  }
  if (!equalCanonicalJson(payload.types, PREDICTFUN_EIP712_TYPES)) {
    throw invalidServerOrder('does not use the canonical EIP-712 types');
  }

  const rawOrder = asRecord(payload.order);
  const orderKeys = [
    'salt',
    'maker',
    'signer',
    'taker',
    'tokenId',
    'makerAmount',
    'takerAmount',
    'expiration',
    'nonce',
    'feeRateBps',
    'side',
    'signatureType',
  ] as const;
  if (!rawOrder || !hasExactKeys(rawOrder, orderKeys)) {
    throw invalidServerOrder('has an invalid order field set');
  }
  const side = requiredUint(rawOrder.side, 'order.side');
  if (side !== '0' && side !== '1') throw invalidServerOrder('has invalid order.side');
  const signatureType = requiredUint(rawOrder.signatureType, 'order.signatureType');
  if (signatureType !== '0') throw invalidServerOrder('has unsupported order.signatureType');
  const order: PredictfunServerOrder = {
    salt: requiredUint(rawOrder.salt, 'order.salt'),
    maker: requiredCanonicalAddress(rawOrder.maker, 'order.maker'),
    signer: requiredCanonicalAddress(rawOrder.signer, 'order.signer'),
    taker: requiredCanonicalAddress(rawOrder.taker, 'order.taker'),
    tokenId: requiredUint(rawOrder.tokenId, 'order.tokenId'),
    makerAmount: requiredUint(rawOrder.makerAmount, 'order.makerAmount'),
    takerAmount: requiredUint(rawOrder.takerAmount, 'order.takerAmount'),
    expiration: requiredUint(rawOrder.expiration, 'order.expiration'),
    nonce: requiredUint(rawOrder.nonce, 'order.nonce'),
    feeRateBps: requiredUint(rawOrder.feeRateBps, 'order.feeRateBps'),
    side,
    signatureType,
  };
  if (order.nonce !== '0' || BigInt(order.feeRateBps) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalidServerOrder('does not use the server builder nonce and fee fields');
  }
  if (
    BigInt(order.tokenId) === 0n ||
    BigInt(order.makerAmount) === 0n ||
    BigInt(order.takerAmount) === 0n
  ) {
    throw invalidServerOrder('has zero tokenId, makerAmount, or takerAmount');
  }
  if (
    order.maker.toLowerCase() !== order.signer.toLowerCase() ||
    BigInt(order.expiration) > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw invalidServerOrder('has inconsistent EOA identity or expiration semantics');
  }

  const rawDomain = asRecord(payload.domain);
  if (!rawDomain || !hasExactKeys(rawDomain, ['name', 'version', 'chainId', 'verifyingContract'])) {
    throw invalidServerOrder('has an invalid domain field set');
  }
  const verifyingContract = requiredCanonicalAddress(
    rawDomain.verifyingContract,
    'domain.verifyingContract',
  );
  if (
    rawDomain.name !== PREDICTFUN_DOMAIN_NAME ||
    rawDomain.version !== PREDICTFUN_DOMAIN_VERSION ||
    rawDomain.chainId !== PREDICTFUN_CHAIN_ID ||
    !PREDICTFUN_KNOWN_EXCHANGES.some(
      (known) => known.toLowerCase() === verifyingContract.toLowerCase(),
    )
  ) {
    throw invalidServerOrder('has an unrecognized EIP-712 domain');
  }
  const domain = {
    name: PREDICTFUN_DOMAIN_NAME,
    version: PREDICTFUN_DOMAIN_VERSION,
    chainId: PREDICTFUN_CHAIN_ID,
    verifyingContract,
  };

  const exchangeAddress = requiredCanonicalAddress(payload.exchangeAddress, 'exchangeAddress');
  if (exchangeAddress.toLowerCase() !== verifyingContract.toLowerCase()) {
    throw invalidServerOrder('exchangeAddress does not match the EIP-712 domain');
  }
  const currencyAddress = requiredCanonicalAddress(payload.currencyAddress, 'currencyAddress');
  if (
    currencyAddress.toLowerCase() !== PREDICTFUN_USDT_BSC.toLowerCase() ||
    payload.currencyDecimal !== 18
  ) {
    throw invalidServerOrder('has unrecognized collateral metadata');
  }
  if (!Number.isSafeInteger(payload.marketId) || Number(payload.marketId) <= 0) {
    throw invalidServerOrder('has invalid marketId');
  }
  const strategy = payload.strategy;
  if (strategy !== 'LIMIT' && strategy !== 'MARKET') {
    throw invalidServerOrder('must use the LIMIT or MARKET strategy');
  }
  // Version 2 is written only for MARKET; a plain LIMIT stays version 1.
  if (
    (strategy === 'MARKET' && buildVersion !== PREDICTFUN_MARKET_SERVER_BUILD_VERSION) ||
    (strategy === 'LIMIT' && buildVersion !== PREDICTFUN_SERVER_BUILD_VERSION)
  ) {
    throw invalidServerOrder('has a strategy that does not match its buildVersion');
  }
  const pricePerShare = requiredUint(payload.pricePerShare, 'pricePerShare');
  if (BigInt(pricePerShare) === 0n || BigInt(pricePerShare) >= ONE_ETHER) {
    throw invalidServerOrder('has invalid pricePerShare');
  }
  for (const control of ['reservedBalancePolicy', 'selfTradePrevention']) {
    if (payload[control] !== undefined) {
      throw invalidServerOrder('has unexpected order controls');
    }
  }
  // The server builder always returns the default here; a MARKET artifact must carry it back.
  if (payload.isMinAmountOut !== undefined && payload.isMinAmountOut !== false) {
    throw invalidServerOrder('has an unsupported isMinAmountOut');
  }
  const slippageBps = payload.slippageBps;
  const isFillOrKill = payload.isFillOrKill;
  const isPostOnly = payload.isPostOnly;
  if (strategy === 'MARKET') {
    // The server builder always writes the slippage the amounts were computed with.
    if (
      typeof slippageBps !== 'string' ||
      !UINT_RE.test(slippageBps) ||
      BigInt(slippageBps) > BigInt(PREDICTFUN_MAX_SLIPPAGE_BPS)
    ) {
      throw invalidServerOrder('must carry a MARKET slippageBps within 0..10000');
    }
    if (isPostOnly !== undefined) throw invalidServerOrder('must not carry post-only on MARKET');
    if (isFillOrKill !== undefined && typeof isFillOrKill !== 'boolean') {
      throw invalidServerOrder('has an invalid isFillOrKill flag');
    }
  } else {
    if (slippageBps !== undefined || isFillOrKill !== undefined) {
      throw invalidServerOrder('has MARKET-only controls on a LIMIT order');
    }
    if (isPostOnly !== undefined && typeof isPostOnly !== 'boolean') {
      throw invalidServerOrder('has an invalid isPostOnly flag');
    }
  }

  const message = asRecord(payload.message);
  const expectedMessage = orderMessage(order);
  if (!message || !hasExactKeys(message, Object.keys(expectedMessage))) {
    throw invalidServerOrder('has an invalid message field set');
  }
  for (const [key, value] of Object.entries(expectedMessage)) {
    if (message[key] !== value) {
      throw invalidServerOrder('message does not match the independently derived order');
    }
  }

  let expectedHash: string;
  let messageHash: string;
  try {
    expectedHash = TypedDataEncoder.hash(domain, ETHERS_PREDICTFUN_ORDER_TYPES, expectedMessage);
    messageHash = TypedDataEncoder.hash(domain, ETHERS_PREDICTFUN_ORDER_TYPES, message);
  } catch {
    throw invalidServerOrder('has invalid typed-data values');
  }
  if (messageHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw invalidServerOrder('message digest does not match the independently derived order');
  }
  const structHash = requiredDigest(payload.structHash, 'structHash');
  if (structHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw invalidServerOrder('structHash does not match the independently derived order');
  }

  return {
    order,
    domain,
    message: expectedMessage,
    marketId: Number(payload.marketId),
    pricePerShare,
    strategy,
    ...(typeof slippageBps === 'string' ? { slippageBps } : {}),
    ...(typeof isFillOrKill === 'boolean' ? { isFillOrKill } : {}),
    ...(typeof isPostOnly === 'boolean' ? { isPostOnly } : {}),
    ...(payload.isMinAmountOut === false ? { isMinAmountOut: false as const } : {}),
  };
}

function invalidHostedBuildField(key: PropertyKey): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message: `predict.fun createOrder field '${String(key)}' is not allowed; value [redacted] was not forwarded`,
    retryable: false,
    exchange: 'predictfun',
  });
}

/** Copy only documented plain-order fields across the hosted Predictefy boundary. */
function predictfunHostedBuildRequest(
  params: PredictfunDirectCreateOrderParams,
): ExecClobBuildOrderParams {
  const unexpected = Reflect.ownKeys(params).find((key) => !PREDICTFUN_BUILD_KEYS.has(String(key)));
  if (unexpected !== undefined) throw invalidHostedBuildField(unexpected);
  return {
    venue: 'predictfun',
    ...(params.idempotencyKey === undefined ? {} : { idempotencyKey: params.idempotencyKey }),
    ...(params.intent === undefined ? {} : { intent: params.intent }),
    ...(params.asset === undefined ? {} : { asset: params.asset }),
    ...(params.outcome === undefined ? {} : { outcome: params.outcome }),
    ...(params.outcomeSide === undefined ? {} : { outcomeSide: params.outcomeSide }),
    isBuy: params.isBuy,
    ...(params.price === undefined ? {} : { price: params.price }),
    ...(params.size === undefined ? {} : { size: params.size }),
    owner: params.owner,
    ...(params.signatureType === undefined ? {} : { signatureType: params.signatureType }),
    ...(params.expiresAt === undefined ? {} : { expiresAt: params.expiresAt }),
    ...(params.taker === undefined ? {} : { taker: params.taker }),
    ...(params.strategy === undefined ? {} : { strategy: params.strategy }),
    ...(params.value === undefined ? {} : { value: params.value }),
    ...(params.slippageBps === undefined ? {} : { slippageBps: params.slippageBps }),
    ...(params.isFillOrKill === undefined ? {} : { isFillOrKill: params.isFillOrKill }),
    ...(params.isPostOnly === undefined ? {} : { isPostOnly: params.isPostOnly }),
  };
}

function intentDecimal(value: unknown, field: string): string {
  const parsed = parseIntentDecimal(value);
  if (parsed) return parsed.text;
  throw invalidServerOrder(`does not match original order intent for ${field}`);
}

function intentUint(value: unknown, field: string): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && UINT_RE.test(value.trim())) {
    return BigInt(value.trim()).toString();
  }
  throw invalidServerOrder(`does not match original order intent for ${field}`);
}

function intentMarketId(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : value;
  const native = typeof raw === 'string' && raw.startsWith('predictfun:') ? raw.slice(11) : raw;
  return intentUint(native, 'outcome');
}

function intentAddress(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isAddress(value)) {
    throw invalidServerOrder(`does not match original order intent for ${field}`);
  }
  try {
    return getAddress(value);
  } catch {
    throw invalidServerOrder(`does not match original order intent for ${field}`);
  }
}

function positiveTokenId(value: unknown): string | null {
  if (typeof value !== 'string' || !UINT_RE.test(value)) return null;
  const parsed = BigInt(value);
  return parsed > 0n && parsed < UINT256_LIMIT ? parsed.toString() : null;
}

function parsePredictfunMarketTokenMapping(value: unknown): PredictfunMarketTokenMapping | null {
  const mapping = asRecord(value);
  const rawMarketId = mapping?.marketId;
  const marketId =
    typeof rawMarketId === 'number'
      ? rawMarketId
      : typeof rawMarketId === 'string' && UINT_RE.test(rawMarketId)
        ? Number(rawMarketId)
        : Number.NaN;
  const isNegRisk = mapping?.isNegRisk;
  const isYieldBearing = mapping?.isYieldBearing;
  const feeRateBps = mapping?.feeRateBps;
  if (
    !mapping ||
    !Number.isSafeInteger(marketId) ||
    marketId <= 0 ||
    typeof isNegRisk !== 'boolean' ||
    typeof isYieldBearing !== 'boolean' ||
    !Number.isSafeInteger(feeRateBps) ||
    Number(feeRateBps) < 0
  ) {
    return null;
  }
  if (!Array.isArray(mapping.outcomes) || mapping.outcomes.length === 0) return null;

  const outcomes: PredictfunMarketOutcomeMapping[] = [];
  const tokenIds = new Set<string>();
  const indexSets = new Set<number>();
  for (const value of mapping.outcomes) {
    const outcome = asRecord(value);
    const onChainId = positiveTokenId(outcome?.onChainId);
    const indexSet = outcome?.indexSet;
    const name = typeof outcome?.name === 'string' ? outcome.name.trim() : '';
    if (
      !onChainId ||
      !Number.isSafeInteger(indexSet) ||
      Number(indexSet) <= 0 ||
      !name ||
      tokenIds.has(onChainId) ||
      indexSets.has(Number(indexSet))
    ) {
      return null;
    }
    tokenIds.add(onChainId);
    indexSets.add(Number(indexSet));
    outcomes.push({ onChainId, indexSet: Number(indexSet), name });
  }
  return {
    marketId,
    isNegRisk,
    isYieldBearing,
    feeRateBps: Number(feeRateBps),
    outcomes,
  };
}

async function resolvePredictfunMarketTokenMapping(
  source: PredictfunMarketTokenMapping | PredictfunMarketTokenMappingResolver,
  marketId: number,
): Promise<PredictfunMarketTokenMapping> {
  if (!source) {
    throw invalidServerOrder('cannot verify the market mapping without a trusted venue result');
  }
  let raw: unknown;
  try {
    raw = typeof source === 'function' ? await source(marketId) : source;
  } catch (error) {
    if (error instanceof PredictefyError) throw error;
    throw invalidServerOrder('could not resolve the market mapping from the trusted venue');
  }
  const mapping = parsePredictfunMarketTokenMapping(raw);
  if (!mapping) throw invalidServerOrder('has an invalid verified market mapping');
  if (mapping.marketId !== marketId) {
    throw invalidServerOrder('verified market mapping does not match order marketId');
  }
  return mapping;
}

/** Mirror the venue SDK's four-way exchange selection. */
function predictfunExchangeAddress(isNegRisk: boolean, isYieldBearing: boolean): string {
  if (isNegRisk) {
    return isYieldBearing
      ? PREDICTFUN_YIELD_BEARING_NEG_RISK_CTF_EXCHANGE
      : PREDICTFUN_NEG_RISK_CTF_EXCHANGE;
  }
  return isYieldBearing ? PREDICTFUN_YIELD_BEARING_CTF_EXCHANGE : PREDICTFUN_CTF_EXCHANGE;
}

function retainSignificantDigits(value: bigint, digits: number): bigint {
  if (value === 0n) return 0n;
  const excess = value.toString().length - digits;
  if (excess <= 0) return value;
  const divisor = 10n ** BigInt(excess);
  return (value / divisor) * divisor;
}

/** Reproduce @predictdotfun/sdk 1.3.8 LIMIT amount rounding from the original intent. */
function predictfunIntentAmounts(
  isBuy: boolean,
  price: string,
  size: string,
): { makerAmount: string; takerAmount: string; pricePerShare: string } {
  let priceWei: bigint;
  let quantityWei: bigint;
  try {
    priceWei = parseUnits(price, 18);
    quantityWei = parseUnits(size, 18);
  } catch {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  const pricePerShare = retainSignificantDigits(priceWei, 3);
  const quantity = retainSignificantDigits(quantityWei, 5);
  const collateral = (pricePerShare * quantity) / ONE_ETHER;
  if (
    pricePerShare <= 0n ||
    pricePerShare >= ONE_ETHER ||
    quantity < 10_000_000_000_000_000n ||
    collateral <= 0n
  ) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  const amounts = {
    makerAmount: (isBuy ? collateral : quantity).toString(),
    takerAmount: (isBuy ? quantity : collateral).toString(),
    pricePerShare: pricePerShare.toString(),
  };
  if (!respectsLimit(isBuy, priceWei, amounts)) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  return amounts;
}

/** Bind every locally derivable artifact field to the caller's original plain-order intent. */
async function assertPredictfunOrderIntent(
  parsed: ParsedPredictfunServerOrder,
  params: PredictfunDirectCreateOrderParams,
  marketMapping: PredictfunMarketTokenMapping | PredictfunMarketTokenMappingResolver,
): Promise<void> {
  if (params.intent !== undefined && params.intent !== 'order') {
    throw invalidServerOrder('does not match original order intent');
  }
  const owner = intentAddress(params.owner, 'owner');
  if (
    parsed.order.signer.toLowerCase() !== owner.toLowerCase() ||
    parsed.order.maker.toLowerCase() !== owner.toLowerCase()
  ) {
    throw invalidServerOrder('does not match original order intent for owner/maker/signer');
  }

  let requestedOutcomeSide: 'YES' | 'NO' | undefined;
  if (params.asset !== undefined) {
    if (params.outcome !== undefined || params.outcomeSide !== undefined) {
      throw invalidServerOrder('does not match original order intent for asset selection');
    }
    if (parsed.order.tokenId !== intentUint(params.asset, 'asset')) {
      throw invalidServerOrder('does not match original order intent for asset/token id');
    }
  } else {
    if (
      params.outcome === undefined ||
      (params.outcomeSide !== 'YES' && params.outcomeSide !== 'NO') ||
      String(parsed.marketId) !== intentMarketId(params.outcome)
    ) {
      throw invalidServerOrder('does not match original order intent for outcome/market id');
    }
    requestedOutcomeSide = params.outcomeSide;
  }

  if (typeof params.isBuy !== 'boolean' || parsed.order.side !== (params.isBuy ? '0' : '1')) {
    throw invalidServerOrder('does not match original order intent for side');
  }
  if ((params.signatureType ?? 0) !== 0 || parsed.order.signatureType !== '0') {
    throw invalidServerOrder('does not match original order intent for signature type');
  }
  const taker = intentAddress(params.taker ?? ZERO_ADDRESS, 'taker');
  if (parsed.order.taker.toLowerCase() !== taker.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for taker');
  }
  if (parsed.strategy === 'MARKET') {
    assertPredictfunMarketIntent(parsed, params);
  } else {
    if (params.strategy !== undefined && params.strategy !== 'LIMIT') {
      throw invalidServerOrder('does not match original order intent for strategy');
    }
    if (
      params.value !== undefined ||
      params.slippageBps !== undefined ||
      params.isFillOrKill !== undefined
    ) {
      throw invalidServerOrder('has MARKET-only fields on a LIMIT order intent');
    }
    const expiration = intentUint(params.expiresAt ?? PREDICTFUN_DEFAULT_EXPIRATION, 'expiration');
    if (parsed.order.expiration !== expiration) {
      throw invalidServerOrder('does not match original order intent for expiration');
    }

    const amounts = predictfunIntentAmounts(
      params.isBuy,
      intentDecimal(params.price, 'price'),
      intentDecimal(params.size, 'size'),
    );
    if (
      parsed.order.makerAmount !== amounts.makerAmount ||
      parsed.order.takerAmount !== amounts.takerAmount ||
      parsed.pricePerShare !== amounts.pricePerShare
    ) {
      throw invalidServerOrder('does not match original order intent for price, size, or amounts');
    }
    // Normalized both ways: a dropped flag must not pass just because the artifact omitted it.
    if ((parsed.isPostOnly ?? false) !== (params.isPostOnly ?? false)) {
      throw invalidServerOrder('does not match original order intent for post-only');
    }
  }

  const mapping = await resolvePredictfunMarketTokenMapping(marketMapping, parsed.marketId);
  const expectedExchange = predictfunExchangeAddress(mapping.isNegRisk, mapping.isYieldBearing);
  if (parsed.domain.verifyingContract.toLowerCase() !== expectedExchange.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for market exchange');
  }
  if (parsed.order.feeRateBps !== String(mapping.feeRateBps)) {
    throw invalidServerOrder('does not match original order intent for market fee');
  }
  if (params.asset !== undefined) {
    if (!mapping.outcomes.some((outcome) => outcome.onChainId === parsed.order.tokenId)) {
      throw invalidServerOrder(
        'does not match original order intent for asset/market token mapping',
      );
    }
    return;
  }

  const matches = mapping.outcomes.filter(
    (outcome) => outcome.name.trim().toUpperCase() === requestedOutcomeSide,
  );
  if (matches.length !== 1 || matches[0]!.onChainId !== parsed.order.tokenId) {
    throw invalidServerOrder('does not match original order intent for outcome/token id');
  }
}

/** MARKET amounts come from the venue book the server read, so bind everything else and bound the
 *  one server-derived quantity: the signed shares can never exceed the requested size. */
function assertPredictfunMarketIntent(
  parsed: ParsedPredictfunServerOrder,
  params: PredictfunDirectCreateOrderParams,
): void {
  if (params.strategy !== 'MARKET') {
    throw invalidServerOrder('does not match original order intent for strategy');
  }
  if (params.price !== undefined) {
    throw invalidServerOrder('does not accept price for a MARKET order intent');
  }
  if (params.expiresAt !== undefined) {
    throw invalidServerOrder('does not accept expiresAt for a MARKET order intent');
  }
  if (params.isPostOnly !== undefined) {
    throw invalidServerOrder('does not accept post-only for a MARKET order intent');
  }
  if (params.value !== undefined && !params.isBuy) {
    throw invalidServerOrder('only accepts value on a MARKET BUY intent');
  }
  if (params.size !== undefined && params.value !== undefined) {
    throw invalidServerOrder('requires either size or value, not both');
  }
  if (params.size === undefined && params.value === undefined) {
    throw invalidServerOrder('requires size or value for a MARKET order intent');
  }
  const slippageBps = intentUint(params.slippageBps, 'slippageBps');
  if (parsed.slippageBps !== slippageBps) {
    throw invalidServerOrder('does not match original order intent for slippageBps');
  }
  if ((parsed.isFillOrKill ?? false) !== (params.isFillOrKill ?? false)) {
    throw invalidServerOrder('does not match original order intent for isFillOrKill');
  }
  const isBuy = parsed.order.side === '0';
  const signedShares = BigInt(isBuy ? parsed.order.takerAmount : parsed.order.makerAmount);
  const signedCollateral = BigInt(isBuy ? parsed.order.makerAmount : parsed.order.takerAmount);
  if (signedShares <= 0n || signedCollateral <= 0n) {
    throw invalidServerOrder('has empty MARKET amounts');
  }
  // A BUY can never pay more than one dollar per share. The server builder caps here; a mutated
  // response must not authorize an unbounded collateral leg either.
  if (isBuy && signedCollateral > signedShares) {
    throw invalidServerOrder('signed collateral above one dollar per share');
  }
  if (isBuy && signedCollateral < ONE_ETHER) {
    throw invalidServerOrder('has a MARKET BUY below the venue 1 USDT minimum');
  }
  if (params.value !== undefined) {
    // The caller's value is a CEILING: the worst-case signed collateral must not exceed it.
    let valueAtoms: bigint;
    try {
      valueAtoms = parseUnits(intentDecimal(params.value, 'value'), 18);
    } catch {
      throw invalidServerOrder('does not match original order intent for value');
    }
    if (signedCollateral > valueAtoms) {
      throw invalidServerOrder('signed more collateral than the original value intent allows');
    }
  }
  if (params.size !== undefined) {
    let requested: bigint;
    try {
      requested = retainSignificantDigits(parseUnits(intentDecimal(params.size, 'size'), 18), 5);
    } catch {
      throw invalidServerOrder('does not match original order intent for size');
    }
    if (signedShares > requested) {
      throw invalidServerOrder('signed more shares than the original order intent requested');
    }
  }
  // The server sets a MARKET expiry to build time + 5 minutes; a wildly different one is not ours.
  const ttl = Number(BigInt(parsed.order.expiration)) - Math.floor(Date.now() / 1000);
  if (ttl < -60 || ttl > 600) {
    throw invalidServerOrder('has a MARKET expiration outside the venue 5-minute window');
  }
}

/** Sign only after reconstructing the complete artifact and binding it to caller intent. */
export async function signPredictfunServerOrder(
  unsigned: unknown,
  signer: ClobTypedDataSigner,
  expectedIntent: PredictfunDirectCreateOrderParams,
  marketMapping: PredictfunMarketTokenMapping | PredictfunMarketTokenMappingResolver,
): Promise<ClobOrderSignature> {
  if (!expectedIntent) {
    throw invalidServerOrder('requires the original order intent before signing');
  }
  if (!marketMapping) {
    throw invalidServerOrder('cannot verify the market mapping without a trusted venue result');
  }
  const parsed = parsePredictfunServerOrder(unsigned);
  await assertPredictfunOrderIntent(parsed, expectedIntent, marketMapping);
  const signature = await signer.signTypedData({
    domain: parsed.domain,
    types: PREDICTFUN_EIP712_TYPES,
    primaryType: PREDICTFUN_PRIMARY_TYPE,
    message: parsed.message,
  });
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) {
    throw invalidServerOrder('signer returned an invalid signature');
  }
  let recovered: string;
  try {
    recovered = verifyTypedData(
      parsed.domain,
      ETHERS_PREDICTFUN_ORDER_TYPES,
      parsed.message,
      signature,
    );
  } catch {
    throw invalidServerOrder('signer returned an unrecoverable signature');
  }
  if (recovered.toLowerCase() !== parsed.order.signer.toLowerCase()) {
    throw invalidServerOrder('signature does not recover the server-bound signer');
  }
  return { signature };
}

/** Build the execution route's exact `POST /v1/orders` body. */
export function buildPredictfunOrderPayload(
  unsigned: unknown,
  signature: string,
): Record<string, unknown> {
  const parsed = parsePredictfunServerOrder(unsigned);
  if (!SIGNATURE_RE.test(signature)) throw invalidServerOrder('has an invalid order signature');
  return {
    data: {
      pricePerShare: parsed.pricePerShare,
      strategy: parsed.strategy,
      // The venue applies a MARKET order's slippage only when these are sent back.
      ...(parsed.isPostOnly === undefined ? {} : { isPostOnly: parsed.isPostOnly }),
      ...(parsed.slippageBps === undefined ? {} : { slippageBps: parsed.slippageBps }),
      ...(parsed.isFillOrKill === undefined ? {} : { isFillOrKill: parsed.isFillOrKill }),
      ...(parsed.isMinAmountOut === undefined ? {} : { isMinAmountOut: parsed.isMinAmountOut }),
      order: {
        ...parsed.order,
        side: Number(parsed.order.side),
        signatureType: Number(parsed.order.signatureType),
        signature,
      },
    },
  };
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * predict.fun owner-order client. Every API key, JWT, signature, and direct order stays on the
 * fixed venue origin; only allowlisted plain build parameters cross the hosted seam.
 */
export class PredictfunAccountClient {
  private readonly volume: VenueVolumeSink;
  private readonly credentials?: PredictfunVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly buildOrder?: PredictfunBuildOrder;
  private readonly reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  private readonly ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** predict.fun outcome-token assignments are immutable once published. */
  private readonly marketTokenMappings = new Map<number, PredictfunMarketTokenMapping>();
  private readonly maxMarketTokenMappings: number;
  private wallet?: Wallet;

  constructor(
    opts: {
      credentials?: PredictfunVenueCredentials;
      fetchImpl?: typeof fetch;
      buildOrder?: PredictfunBuildOrder;
      reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
      ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
      /** LRU cap for cached market token mappings (positive integer, default 1000). */
      maxMarketTokenMappings?: number;
    } = {},
  ) {
    const maxMappings =
      opts.maxMarketTokenMappings === undefined
        ? MAX_MARKET_TOKEN_MAPPINGS
        : opts.maxMarketTokenMappings;
    if (typeof maxMappings !== 'number' || !Number.isInteger(maxMappings) || maxMappings < 1) {
      throw new RangeError('maxMarketTokenMappings must be a positive integer');
    }
    this.maxMarketTokenMappings = maxMappings;
    this.volume = new VenueVolumeSink('predictfun', opts);
    this.credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.buildOrder = opts.buildOrder;
    this.reserveOrder = opts.reserveOrder;
    this.ackOrder = opts.ackOrder;
  }

  /** Whether this SDK instance can authenticate owner requests entirely in-process. */
  isConfigured(): boolean {
    return Boolean(this.credentials?.apiKey && this.credentials.privateKey);
  }

  /** Build at Predictefy, verify and sign locally, then submit under the caller's own JWT. */
  async createOrder(
    params: PredictfunDirectCreateOrderParams,
    signer: ClobTypedDataSigner,
  ): Promise<PredictfunDirectOrderSubmission> {
    if (!this.buildOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_BASE_URL_REQUIRED',
        message:
          'predict.fun venue-direct createOrder requires a configured Predictefy execution build client',
        retryable: false,
        exchange: 'predictfun',
      });
    }
    const reserveOrder = this.reserveOrder;
    if (!reserveOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_RESERVATION_CLIENT_REQUIRED',
        message:
          'predict.fun venue-direct createOrder requires a configured Predictefy execution reservation client',
        retryable: false,
        exchange: 'predictfun',
      });
    }
    const built = await this.buildOrder(predictfunHostedBuildRequest(params));
    if (built.venue !== 'predictfun' || built.intent !== 'order') {
      throw invalidServerOrder('build response has the wrong venue or intent');
    }
    const signed = await signPredictfunServerOrder(built.unsigned, signer, params, (marketId) =>
      this.marketTokenMapping(marketId),
    );
    const credentials = this.requireCredentials();
    const token = await this.exchangeJwt(credentials);
    const payload = buildPredictfunOrderPayload(built.unsigned, signed.signature);
    // The signed salt is fixed before the write and survives an unknown venue outcome.
    const sentClientOrderId = String(asRecord(asRecord(payload.data)?.order)?.salt ?? '');
    // Reserve after signing so the 120 s token is not spent on the signer.
    const reservation = await reserveOrder({
      venue: 'predictfun',
      executionId: built.executionId,
      ...(params.strategy === 'MARKET' ? { unsigned: built.unsigned } : {}),
    });
    // The server compares the artifact with stored truth. Independently bind the signed spend
    // to its returned budget before any venue order POST, even if the build response was altered.
    const parsed = parsePredictfunServerOrder(built.unsigned);
    const collateral = BigInt(
      parsed.order.side === '0' ? parsed.order.makerAmount : parsed.order.takerAmount,
    );
    // Match server notional accounting: converting the floating reservation back to atoms can
    // round below a valid signed amount. MARKET artifact equality is enforced by the server.
    const reservedNotional = reservation.reservedNotional;
    const signedNotional = Number(collateral) / 1e18;
    if (
      !Number.isFinite(reservedNotional) ||
      reservedNotional < 0 ||
      !Number.isFinite(signedNotional)
    ) {
      throw invalidServerOrder('has an invalid spend reservation');
    }
    if (signedNotional > reservedNotional) {
      throw invalidServerOrder('signed collateral exceeds the spend reservation');
    }
    let raw: unknown;
    try {
      raw = await this.venueJson('POST', PREDICTFUN_ORDER_PATH, credentials.apiKey, token, payload);
    } catch (error) {
      throw outcomeUnknown(error, built.executionId, sentClientOrderId) ?? error;
    }
    const response = asRecord(raw);
    if (response?.success === false) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_ORDER_REJECTED',
        message: 'predict.fun rejected the order',
        retryable: false,
        exchange: 'predictfun',
      });
    }
    let orderId: string;
    let orderHash: string;
    let status: string;
    try {
      if (response?.success !== true) {
        throw invalidResponse('predict.fun order response omitted a success confirmation');
      }
      const data = asRecord(response.data);
      const parsedOrderId = stringValue(data?.orderId);
      const parsedOrderHash = stringValue(data?.orderHash);
      if (!parsedOrderId || !parsedOrderHash) {
        throw invalidResponse('predict.fun order response omitted orderId or orderHash');
      }
      orderId = parsedOrderId;
      orderHash = parsedOrderHash;
      status = stringValue(data?.status)?.toLowerCase() ?? 'acked';
    } catch (error) {
      throw outcomeUnknown(error, built.executionId, sentClientOrderId) ?? error;
    }
    // 2026-12-02: one placed observation as soon as the venue accepts, before the hosted ack,
    // so an ack failure never hides it; never changes this result.
    const market = params.strategy === 'MARKET';
    const asset = params.asset ?? params.outcome;
    this.volume.placed({
      instrumentId: asset === undefined || asset === null ? null : String(asset).trim() || null,
      outcomeId: params.outcomeSide ?? null,
      orderId: String(orderId),
      quantity: sdkVolumeAmount(params.size, 'share'),
      limitPrice: market ? null : sdkVolumeAmount(params.price, 'probability'),
      side: params.isBuy ? 'buy' : 'sell',
      orderType: market ? 'market' : 'limit',
    });
    const acknowledgement = await this.acknowledge({
      venue: 'predictfun',
      executionId: built.executionId,
      venueRef: orderId,
      owner: params.owner,
      reservationToken: reservation.reservationToken,
    });
    return {
      executionId: built.executionId,
      orderId,
      orderHash,
      status,
      raw,
      ...acknowledgement,
    };
  }

  private async acknowledge(
    params: ExecAckOrderParams,
  ): Promise<{ acknowledged: boolean; acknowledgmentError?: string }> {
    if (!params.executionId) {
      return { acknowledged: false };
    }
    if (!params.venueRef) {
      return {
        acknowledged: false,
        acknowledgmentError: 'venue response did not include an order id',
      };
    }
    const ackOrder = this.ackOrder;
    if (!ackOrder) {
      return { acknowledged: false, acknowledgmentError: 'acknowledgment client is unavailable' };
    }
    try {
      await ackOrder(params);
      return { acknowledged: true };
    } catch (error) {
      return {
        acknowledged: false,
        acknowledgmentError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Fetch a bounded, deduplicated snapshot of OPEN orders, optionally filtered locally. */
  fetchOpenOrders(marketId?: string | number): Promise<AccountOpenOrderRow[]> {
    return this.fetchOrders('OPEN', marketId);
  }

  /** Fetch one owner order by the distinct order hash returned from order creation. */
  async fetchOrder(orderHash: string): Promise<AccountOpenOrderRow> {
    const hash = this.requireOrderHash(orderHash);
    const credentials = this.requireCredentials();
    const token = await this.exchangeJwt(credentials);
    const raw = await this.venueJson(
      'GET',
      `${PREDICTFUN_ORDER_PATH}/${encodeURIComponent(hash)}`,
      credentials.apiKey,
      token,
    );
    const envelope = asRecord(raw);
    const data = asRecord(envelope?.data);
    const order = asRecord(data?.order);
    if (
      envelope?.success !== true ||
      !data ||
      typeof order?.hash !== 'string' ||
      order.hash.toLowerCase() !== hash.toLowerCase()
    ) {
      throw invalidResponse(
        'predict.fun order response was incomplete or returned a mismatched hash',
      );
    }
    const normalized = normalizePredictfunOrder(data as PredictfunOrderData);
    if (!normalized)
      throw invalidResponse('predict.fun order response omitted required order fields');
    return normalized;
  }

  /** A complete cancel requires caller-built gas policy plus a signed and broadcast BSC tx. */
  async cancelOrder(_orderId: string): Promise<never> {
    throw unsupported(
      'cancelOrder',
      'full cancellation requires an on-chain CTFExchange.cancelOrders transaction signed and broadcast by the caller; /v1/orders/remove is only an orderbook removal',
    );
  }

  async fetchPositions(): Promise<never> {
    throw unsupported('positions', 'positions stay on the existing hosted public path');
  }

  async fetchBalance(): Promise<never> {
    throw unsupported('balances', 'the venue documents no balance endpoint');
  }

  async fetchMyTrades(): Promise<never> {
    throw unsupported('fills', 'fills require CTFExchange event derivation, which is not built');
  }

  private async fetchOrders(
    status: 'OPEN',
    marketId?: string | number,
  ): Promise<AccountOpenOrderRow[]> {
    const credentials = this.requireCredentials();
    const token = await this.exchangeJwt(credentials);
    const rows: AccountOpenOrderRow[] = [];
    const seenOrderIds = new Set<string>();
    const seenCursors = new Set<string>();
    let after: string | undefined;

    for (let page = 0; page < ORDER_MAX_PAGES && rows.length < ORDER_MAX_ROWS; page++) {
      const query = buildQuery({ first: ORDER_PAGE_SIZE, after, status });
      const raw = await this.venueJson(
        'GET',
        `${PREDICTFUN_ORDER_PATH}?${query}`,
        credentials.apiKey,
        token,
      );
      const envelope = asRecord(raw) as PredictfunEnvelope<unknown> | null;
      if (envelope?.success !== true || !Array.isArray(envelope.data)) {
        throw invalidResponse('predict.fun orders response omitted success=true or data[]');
      }
      if (
        envelope.cursor !== undefined &&
        envelope.cursor !== null &&
        (typeof envelope.cursor !== 'string' || envelope.cursor.length === 0)
      ) {
        throw invalidResponse('predict.fun orders response returned a malformed cursor');
      }

      for (const value of envelope.data) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
        const normalized = normalizePredictfunOrder(value as PredictfunOrderData);
        if (!normalized || seenOrderIds.has(normalized.orderId)) continue;
        seenOrderIds.add(normalized.orderId);
        rows.push(normalized);
        if (rows.length >= ORDER_MAX_ROWS) break;
      }

      const nextCursor = typeof envelope.cursor === 'string' ? envelope.cursor : undefined;
      if (
        envelope.data.length === 0 ||
        !nextCursor ||
        seenCursors.has(nextCursor) ||
        rows.length >= ORDER_MAX_ROWS
      ) {
        break;
      }
      seenCursors.add(nextCursor);
      after = nextCursor;
    }

    if (marketId === undefined) return rows;
    const selectedMarket = String(marketId);
    return rows.filter((row) => row.marketId === selectedMarket);
  }

  private async marketTokenMapping(marketId: number): Promise<PredictfunMarketTokenMapping> {
    const cached = this.marketTokenMappings.get(marketId);
    if (cached) {
      // Re-insert so the Map's insertion order tracks recency (true LRU).
      this.marketTokenMappings.delete(marketId);
      this.marketTokenMappings.set(marketId, cached);
      return cached;
    }
    const credentials = this.requireCredentials();
    const raw = await this.venueJson(
      'GET',
      `${PREDICTFUN_MARKET_PATH}/${encodeURIComponent(String(marketId))}`,
      credentials.apiKey,
    );
    const envelope = asRecord(raw);
    const market = asRecord(envelope?.data);
    if (envelope?.success !== true || !market) {
      throw invalidResponse('predict.fun market response omitted success=true or data');
    }
    const mapping = parsePredictfunMarketTokenMapping({
      marketId: market.id,
      isNegRisk: market.isNegRisk,
      isYieldBearing: market.isYieldBearing,
      feeRateBps: market.feeRateBps,
      outcomes: market.outcomes,
    });
    if (!mapping) {
      throw invalidResponse('predict.fun market response omitted valid named outcome mappings');
    }
    if (mapping.marketId !== marketId) {
      throw invalidResponse('predict.fun market response returned a mismatched market id');
    }
    this.rememberMarketTokenMapping(marketId, mapping);
    return mapping;
  }

  /** Insert as most recent and evict the least recently used entry first when at the cap. */
  private rememberMarketTokenMapping(
    marketId: number,
    mapping: PredictfunMarketTokenMapping,
  ): void {
    this.marketTokenMappings.delete(marketId);
    if (this.marketTokenMappings.size >= this.maxMarketTokenMappings) {
      const oldest = this.marketTokenMappings.keys().next();
      if (!oldest.done) this.marketTokenMappings.delete(oldest.value);
    }
    this.marketTokenMappings.set(marketId, mapping);
  }

  private async exchangeJwt(credentials: PredictfunVenueCredentials): Promise<string> {
    const messageRaw = await this.venueJson(
      'GET',
      PREDICTFUN_AUTH_MESSAGE_PATH,
      credentials.apiKey,
    );
    const messageEnvelope = asRecord(
      messageRaw,
    ) as PredictfunEnvelope<PredictfunAuthMessage> | null;
    const message = asRecord(messageEnvelope?.data)?.message;
    if (messageEnvelope?.success !== true || typeof message !== 'string' || message.length === 0) {
      throw invalidResponse('predict.fun auth-message response omitted the dynamic message');
    }

    const wallet = this.requireWallet(credentials.privateKey);
    const signature = await wallet.signMessage(message);
    const tokenRaw = await this.venueJson(
      'POST',
      PREDICTFUN_AUTH_PATH,
      credentials.apiKey,
      undefined,
      {
        signer: wallet.address,
        signature,
        message,
      },
    );
    const tokenEnvelope = asRecord(tokenRaw) as PredictfunEnvelope<PredictfunAuthToken> | null;
    const token = asRecord(tokenEnvelope?.data)?.token;
    if (tokenEnvelope?.success !== true || typeof token !== 'string' || token.length === 0) {
      throw invalidResponse('predict.fun auth response omitted the bearer token');
    }
    return token;
  }

  private requireCredentials(): PredictfunVenueCredentials {
    if (this.credentials?.apiKey && this.credentials.privateKey) return this.credentials;
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: 'predictfun apiKey and privateKey are required for owner requests',
      retryable: false,
      exchange: 'predictfun',
    });
  }

  private requireWallet(privateKey: string): Wallet {
    if (this.wallet) return this.wallet;
    try {
      this.wallet = new Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`);
      return this.wallet;
    } catch {
      throw new ValidationError({
        status: 400,
        code: 'VALIDATION_ERROR',
        message: 'predictfun privateKey is invalid',
        retryable: false,
        exchange: 'predictfun',
      });
    }
  }

  private requireOrderHash(orderHash: string): string {
    const hash = typeof orderHash === 'string' ? orderHash.trim() : '';
    if (hash) return hash;
    throw new ValidationError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'predict.fun orderHash is required',
      retryable: false,
      exchange: 'predictfun',
    });
  }

  private async venueJson(
    method: 'GET' | 'POST',
    path: string,
    apiKey: string,
    authToken?: string,
    payload?: unknown,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${PREDICTFUN_API_URL}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          'x-api-key': apiKey,
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        // Refuse redirects so no API key, JWT, or signed auth message can cross this host.
        redirect: 'error',
      });
    } catch (error) {
      throw apiNetworkError(error);
    }

    let raw: unknown;
    try {
      const text = await response.text();
      raw = text ? JSON.parse(text) : null;
    } catch {
      const error = invalidResponse('predict.fun API returned unreadable JSON');
      if (response.status >= 400 && response.status < 500) definitiveOutcomeErrors.add(error);
      throw error;
    }
    if (response.ok) return raw;
    throw new NetworkError({
      status: response.status,
      code: 'VENUE_HTTP_ERROR',
      message: `predict.fun API request failed with HTTP ${response.status}`,
      retryable: response.status === 429 || response.status >= 500,
      exchange: 'predictfun',
    });
  }
}
