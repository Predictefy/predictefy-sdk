import {
  SigningKey,
  TypedDataEncoder,
  Wallet,
  computeAddress,
  concat,
  getAddress,
  isAddress,
  keccak256,
  parseUnits,
  recoverAddress,
  verifyTypedData,
} from 'ethers';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  receipt as directReceipt,
  refusableReceipt as directRefusableReceipt,
  record as directRecord,
} from '../direct-transport/adapters/shared.js';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { Fill } from '../direct-transport/direct-wal.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import { validId as directValidId } from '../direct-transport/wal-state.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import {
  DirectExecutionOutcomeUnknownError,
  NetworkError,
  NotSupportedError,
  PredictefyError,
  ValidationError,
} from '../errors.js';
import {
  EXCHANGE,
  estimateFee,
  type FeeQuery,
  isPredictOrderId,
  migrationApproval,
  predictApproval,
  predictReceipt,
  preparePredictOrder,
  readMarket,
  removal,
  removalResult,
  resolvePosition,
  validOrderId,
  type VenueRead,
  type ApprovalAction,
  type Prevention,
  type Protocol,
} from './predictfun-protocol.js';
import {
  normalizePredictfunOrder,
  normalizePredictfunActivity,
  type PredictfunActivity,
} from '../account/normalize-predictfun.js';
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
import { parseIntentDecimal, plainDecimal, respectsLimit } from './lossless-decimal.js';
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
const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const PREDICTFUN_MAX_SLIPPAGE_BPS_BIG = BigInt(PREDICTFUN_MAX_SLIPPAGE_BPS);
const ONE_ETHER = 1_000_000_000_000_000_000n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const SURROGATE_RE = /\p{Cs}/u;
const WHITESPACE_RE = /\s/;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}\p{Cs}]/u;
const POW10_BIGINT: readonly bigint[] = [
  1n,
  10n,
  100n,
  1_000n,
  10_000n,
  100_000n,
  1_000_000n,
  10_000_000n,
  100_000_000n,
  1_000_000_000n,
  10_000_000_000n,
  100_000_000_000n,
  1_000_000_000_000n,
  10_000_000_000_000n,
  100_000_000_000_000n,
  1_000_000_000_000_000n,
  10_000_000_000_000_000n,
  100_000_000_000_000_000n,
  1_000_000_000_000_000_000n,
];

function pow10BigInt(exp: number): bigint {
  return exp >= 0 && exp < POW10_BIGINT.length ? POW10_BIGINT[exp]! : 10n ** BigInt(exp);
}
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
const PREDICTFUN_KNOWN_EXCHANGES_LOWER = new Set(
  PREDICTFUN_KNOWN_EXCHANGES.map((exchange) => exchange.toLowerCase()),
);
export const PREDICTFUN_USDT_BSC = getAddress('0x55d398326f99059fF775485246999027B3197955');
const PREDICTFUN_USDT_BSC_LOWER = PREDICTFUN_USDT_BSC.toLowerCase();

const PREDICTFUN_BUILD_KEYS = new Set([
  'builder',
  'selfTradePrevention',
  'availableCollateralWei',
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
const PREDICTFUN_ORDER_ENCODER = TypedDataEncoder.from(ETHERS_PREDICTFUN_ORDER_TYPES);
const PREDICTFUN_DOMAIN_HASH_BY_EXCHANGE = new Map<string, string>(
  PREDICTFUN_KNOWN_EXCHANGES.map((verifyingContract) => [
    verifyingContract.toLowerCase(),
    TypedDataEncoder.hashDomain({
      name: PREDICTFUN_DOMAIN_NAME,
      version: PREDICTFUN_DOMAIN_VERSION,
      chainId: PREDICTFUN_CHAIN_ID,
      verifyingContract,
    }),
  ]),
);

const PREDICTFUN_ORDER_KEY_SET = new Set([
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
]);
const PREDICTFUN_DOMAIN_KEY_SET = new Set(['name', 'version', 'chainId', 'verifyingContract']);

function hashPredictfunOrder(verifyingContract: string, message: Record<string, unknown>): string {
  const domainHash = PREDICTFUN_DOMAIN_HASH_BY_EXCHANGE.get(verifyingContract.toLowerCase());
  if (domainHash === undefined) {
    return TypedDataEncoder.hash(
      {
        name: PREDICTFUN_DOMAIN_NAME,
        version: PREDICTFUN_DOMAIN_VERSION,
        chainId: PREDICTFUN_CHAIN_ID,
        verifyingContract,
      },
      ETHERS_PREDICTFUN_ORDER_TYPES,
      message,
    );
  }
  return keccak256(concat(['0x1901', domainHash, PREDICTFUN_ORDER_ENCODER.hash(message)]));
}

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

/** Only the available collateral balance stays local to this client. */
export interface PredictfunDirectCreateOrderParams {
  /** Optional 32-byte integration tag on Predict markets. */
  builder?: string;
  selfTradePrevention?: Prevention;
  /** Spendable USDT in wei after other reservations, capped by the Exchange allowance. */
  availableCollateralWei?: string;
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
  /** Fee-inclusive USDT needed by a Predict bid in wei. Zero for asks. */
  requiredCollateral?: string;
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

function hasExactKeySet(record: Record<string, unknown>, expected: ReadonlySet<string>): boolean {
  let count = 0;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (!expected.has(key)) return false;
    count += 1;
  }
  return count === expected.size;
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
  if (!rawOrder || !hasExactKeySet(rawOrder, PREDICTFUN_ORDER_KEY_SET)) {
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
  if (order.nonce !== '0' || BigInt(order.feeRateBps) > MAX_SAFE_INT_BIG) {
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
    BigInt(order.expiration) > MAX_SAFE_INT_BIG
  ) {
    throw invalidServerOrder('has inconsistent EOA identity or expiration semantics');
  }

  const rawDomain = asRecord(payload.domain);
  if (!rawDomain || !hasExactKeySet(rawDomain, PREDICTFUN_DOMAIN_KEY_SET)) {
    throw invalidServerOrder('has an invalid domain field set');
  }
  const verifyingContract = requiredCanonicalAddress(
    rawDomain.verifyingContract,
    'domain.verifyingContract',
  );
  const verifyingContractLower = verifyingContract.toLowerCase();
  if (
    rawDomain.name !== PREDICTFUN_DOMAIN_NAME ||
    rawDomain.version !== PREDICTFUN_DOMAIN_VERSION ||
    rawDomain.chainId !== PREDICTFUN_CHAIN_ID ||
    !PREDICTFUN_KNOWN_EXCHANGES_LOWER.has(verifyingContractLower)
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
  if (exchangeAddress.toLowerCase() !== verifyingContractLower) {
    throw invalidServerOrder('exchangeAddress does not match the EIP-712 domain');
  }
  const currencyAddress = requiredCanonicalAddress(payload.currencyAddress, 'currencyAddress');
  if (
    currencyAddress.toLowerCase() !== PREDICTFUN_USDT_BSC_LOWER ||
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
  if (payload.reservedBalancePolicy !== undefined || payload.selfTradePrevention !== undefined) {
    throw invalidServerOrder('has unexpected order controls');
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
      BigInt(slippageBps) > PREDICTFUN_MAX_SLIPPAGE_BPS_BIG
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
  if (!message || !hasExactKeySet(message, PREDICTFUN_ORDER_KEY_SET)) {
    throw invalidServerOrder('has an invalid message field set');
  }
  for (const key in expectedMessage) {
    if (!Object.hasOwn(expectedMessage, key)) continue;
    if (message[key] !== expectedMessage[key]) {
      throw invalidServerOrder('message does not match the independently derived order');
    }
  }

  let expectedHash: string;
  try {
    expectedHash = hashPredictfunOrder(verifyingContract, expectedMessage);
  } catch {
    throw invalidServerOrder('has invalid typed-data values');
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
    ...(params.builder === undefined ? {} : { builder: params.builder }),
    ...(params.selfTradePrevention === undefined
      ? {}
      : { selfTradePrevention: params.selfTradePrevention }),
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
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (UINT_RE.test(trimmed)) return BigInt(trimmed).toString();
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
function assertPredictfunOrderTerms(
  parsed: ParsedPredictfunServerOrder,
  params: PredictfunDirectCreateOrderParams,
) {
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

  return requestedOutcomeSide;
}

async function assertPredictfunOrderIntent(
  parsed: ParsedPredictfunServerOrder,
  params: PredictfunDirectCreateOrderParams,
  marketMapping: PredictfunMarketTokenMapping | PredictfunMarketTokenMappingResolver,
): Promise<void> {
  const requestedOutcomeSide = assertPredictfunOrderTerms(parsed, params);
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

// Validate the complete version 3 envelope before exposing any order to the signer.
function verifyHostedPredictOrder(
  unsigned: unknown,
  params: PredictfunDirectCreateOrderParams,
  market: Record<string, unknown>,
  wallet: string,
) {
  const artifact = asRecord(unsigned);
  const order = asRecord(artifact?.order);
  if (
    !artifact ||
    !order ||
    typeof order.expiration !== 'number' ||
    (params.intent !== undefined && params.intent !== 'order') ||
    typeof params.isBuy !== 'boolean' ||
    (params.signatureType ?? 0) !== 0 ||
    intentAddress(params.owner, 'owner') !== wallet ||
    intentAddress(params.taker ?? ZERO_ADDRESS, 'taker') !== ZERO_ADDRESS
  ) {
    throw invalidServerOrder('has an invalid Predict order or trading wallet');
  }
  const { asset, outcome, outcomeSide, isBuy } = params;
  if (
    asset === undefined
      ? outcome === undefined ||
        (outcomeSide !== 'YES' && outcomeSide !== 'NO') ||
        intentMarketId(outcome) !== String(artifact.marketId)
      : outcome !== undefined || outcomeSide !== undefined
  ) {
    throw invalidServerOrder('does not match original Predict market selection');
  }
  const positionId = resolvePosition(
    market,
    asset === undefined ? undefined : intentUint(asset, 'asset'),
    outcomeSide,
  );
  const makerAmount = requiredUint(order.makerAmount, 'makerAmount');
  const takerAmount = requiredUint(order.takerAmount, 'takerAmount');
  const shares = BigInt(isBuy ? takerAmount : makerAmount);
  const collateral = BigInt(isBuy ? makerAmount : takerAmount);
  const price = requiredUint(artifact.price, 'price');
  const now = Math.floor(Date.now() / 1000);
  const taking = params.strategy === 'MARKET';
  const slippageBps = taking ? Number(intentUint(params.slippageBps, 'slippageBps')) : 0;
  if (taking) {
    const value = params.value !== undefined;
    const requested = parseIntentDecimal(value ? params.value : params.size)?.units;
    if (
      params.price !== undefined ||
      params.expiresAt !== undefined ||
      params.isPostOnly !== undefined ||
      (params.isFillOrKill !== undefined && typeof params.isFillOrKill !== 'boolean') ||
      (value && (!isBuy || params.size !== undefined)) ||
      !requested ||
      (value
        ? collateral > requested
        : shares > requested || (params.isFillOrKill && shares !== requested)) ||
      order.expiration > now + 600 ||
      slippageBps > PREDICTFUN_MAX_SLIPPAGE_BPS
    ) {
      throw invalidServerOrder('does not match original Predict MARKET intent');
    }
    if (value) {
      const priceWei = BigInt(price);
      if (priceWei === 0n) throw invalidServerOrder('has invalid price');
      // The server floors cost, so round up to the least shares that could cost this much.
      const minQuotedShares = (collateral * ONE_ETHER + priceWei - 1n) / priceWei;
      const minShares = (minQuotedShares * BigInt(10000 - slippageBps)) / 10000n;
      if (shares < minShares) throw invalidServerOrder('does not match Predict MARKET slippage');
    } else {
      const cost = (BigInt(price) * shares) / ONE_ETHER;
      const factor = BigInt(10000 + (isBuy ? slippageBps : -slippageBps));
      if (collateral !== (cost * factor) / 10000n)
        throw invalidServerOrder('does not match Predict MARKET slippage');
    }
  } else if (
    (params.strategy !== undefined && params.strategy !== 'LIMIT') ||
    params.value !== undefined ||
    params.slippageBps !== undefined ||
    params.isFillOrKill !== undefined ||
    (params.isPostOnly !== undefined && typeof params.isPostOnly !== 'boolean') ||
    (params.expiresAt !== undefined &&
      intentUint(params.expiresAt, 'expiration') !== String(order.expiration)) ||
    parseIntentDecimal(params.price)?.units !== BigInt(price) ||
    parseIntentDecimal(params.size)?.units !== shares
  ) {
    throw invalidServerOrder('does not match original Predict LIMIT intent');
  }
  const prepared = preparePredictOrder(
    {
      maker: wallet,
      positionId,
      salt: requiredUint(order.salt, 'salt'),
      makerAmount,
      takerAmount,
      isBuy,
      expiration: order.expiration,
      price,
      timeInForce: taking ? (params.isFillOrKill ? 'FOK' : 'IOC') : 'GTD',
      isPostOnly: params.isPostOnly,
      slippageBps,
      valueBid: params.value !== undefined,
      builder: params.builder,
      selfTradePrevention: params.selfTradePrevention,
    },
    market,
    now,
  );
  const typedData = {
    ...prepared.typedData,
    types: {
      EIP712Domain: PREDICTFUN_EIP712_TYPES.EIP712Domain.map((field) => ({ ...field })),
      ...prepared.typedData.types,
    },
  };
  const canonical = {
    venue: 'predictfun',
    protocol: 'PREDICT',
    buildVersion: 3,
    marketId: Number(market.id),
    ...typedData,
    order: typedData.message,
    structHash: prepared.hash,
    exchangeAddress: EXCHANGE,
    currencyAddress: PREDICTFUN_USDT_BSC,
    currencyDecimal: 18,
    ...prepared.controls,
  };
  if (!equalCanonicalJson(unsigned, canonical))
    throw invalidServerOrder('does not match the canonical Predict order, controls or digest');
  return { ...prepared, typedData };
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
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * predict.fun owner-order client. Every API key, JWT, signature, and direct order stays on the
 * fixed venue origin; only allowlisted plain build parameters cross the hosted seam.
 */
export class PredictfunAccountClient {
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: PredictfunVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly buildOrder?: PredictfunBuildOrder;
  private readonly reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  private readonly ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** Only pre-category legacy mappings are immutable. */
  private readonly marketTokenMappings = new Map<number, PredictfunMarketTokenMapping>();
  private readonly maxMarketTokenMappings: number;
  #wallet?: Wallet;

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
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.buildOrder = opts.buildOrder;
    this.reserveOrder = opts.reserveOrder;
    this.ackOrder = opts.ackOrder;
  }

  /** Whether this SDK instance can authenticate owner requests entirely in-process. */
  isConfigured(): boolean {
    return Boolean(this.#credentials?.apiKey && this.#credentials.privateKey);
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
    const artifact = asRecord(built.unsigned);
    const marketId = artifact?.marketId;
    if (typeof marketId !== 'number' || !Number.isSafeInteger(marketId) || marketId <= 0)
      throw invalidServerOrder('has invalid marketId');
    const mapping = await this.marketTokenMapping(marketId);
    const credentials = this.requireCredentials();
    let signPayload: () => Promise<Record<string, unknown>>;
    let token: string;
    let sentClientOrderId: string;
    let predictHash: string | undefined;
    let requiredCollateral: string | undefined;
    let collateral: bigint;
    if ('protocol' in mapping) {
      const prepared = verifyHostedPredictOrder(
        built.unsigned,
        params,
        mapping.market,
        this.requireWallet(credentials.privateKey).address,
      );
      token = await this.exchangeJwt(credentials);
      requiredCollateral = await prepared.requiredCollateral(
        (path) => this.venueJson('GET', path, credentials.apiKey, token),
        params.availableCollateralWei,
      );
      const { side, takerAmount } = prepared.typedData.message;
      collateral = BigInt(side === 0 ? requiredCollateral : takerAmount);
      signPayload = async () => prepared.payload(await signer.signTypedData(prepared.typedData));
      predictHash = prepared.hash;
      sentClientOrderId = prepared.salt;
    } else {
      if (
        artifact?.protocol === 'PREDICT' ||
        params.builder !== undefined ||
        params.selfTradePrevention !== undefined
      )
        throw invalidServerOrder('Predict order controls require a Predict market');
      const parsed = parsePredictfunServerOrder(built.unsigned);
      collateral = BigInt(
        parsed.order.side === '0' ? parsed.order.makerAmount : parsed.order.takerAmount,
      );
      // Refuse an altered artifact before it takes a reservation. Signing checks it again.
      await assertPredictfunOrderIntent(parsed, params, mapping);
      token = await this.exchangeJwt(credentials);
      signPayload = async () => {
        const signed = await signPredictfunServerOrder(built.unsigned, signer, params, mapping);
        return buildPredictfunOrderPayload(built.unsigned, signed.signature);
      };
      sentClientOrderId = parsed.order.salt;
    }
    // Reserve before signing, so a refused reservation never leaves a signed order behind. A signer
    // slower than the token's lifetime only loses the ack: the server keeps the expired hold.
    // The server requires the exact artifact for every Predict order and every MARKET order.
    const reservation = await reserveOrder({
      venue: 'predictfun',
      executionId: built.executionId,
      ...(predictHash !== undefined || params.strategy === 'MARKET'
        ? { unsigned: built.unsigned }
        : {}),
    });
    // The server compares the artifact with stored truth. Independently bind the order's
    // spend to its returned budget before signing, even if the build response was altered.
    const { reservedNotional } = reservation;
    if (!Number.isFinite(reservedNotional) || reservedNotional < 0)
      throw invalidServerOrder('has an invalid spend reservation');
    // Comparing a Predict bid as a float can round away the entire fee. Keep legacy
    // notional rounding for existing reservations and non-spending asks.
    if (requiredCollateral !== undefined && requiredCollateral !== '0') {
      const budget = parseIntentDecimal(plainDecimal(reservedNotional))?.units;
      if (budget == null || collateral > budget)
        throw invalidServerOrder(
          'required collateral including fees exceeds the spend reservation',
        );
    } else if (Number(collateral) / 1e18 > reservedNotional) {
      throw invalidServerOrder('signed collateral exceeds the spend reservation');
    }
    const payload = await signPayload();
    let raw: unknown;
    try {
      raw = await this.venueJson(
        'POST',
        predictHash ? '/v2/orders' : PREDICTFUN_ORDER_PATH,
        credentials.apiKey,
        token,
        payload,
      );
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
      const parsedOrderId = predictHash
        ? predictReceipt(response, predictHash)
        : stringValue(data?.orderId);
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
      ...(requiredCollateral === undefined ? {} : { requiredCollateral }),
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
  async fetchOpenOrders(
    marketId?: string | number,
    protocol?: Protocol,
  ): Promise<AccountOpenOrderRow[]> {
    const credentials = this.requireCredentials();
    const token = await this.exchangeJwt(credentials);
    const get: VenueRead = (path) => this.venueJson('GET', path, credentials.apiKey, token);
    const rows: AccountOpenOrderRow[] = [];
    // Ids and cursors are scoped to one book. Reuse only the authentication.
    for (const book of protocol ? [protocol] : (['LEGACY', 'PREDICT'] as const)) {
      rows.push(...(await this.fetchOrders(get, book)));
    }
    if (marketId === undefined) return rows;
    const targetMarketId = String(marketId);
    const filtered: AccountOpenOrderRow[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i]!.marketId === targetMarketId) filtered.push(rows[i]!);
    }
    return filtered;
  }

  /** Fetch one owner order by the distinct order hash returned from order creation. */
  async fetchOrder(orderHash: string, protocol?: Protocol): Promise<AccountOpenOrderRow> {
    const hash = this.requireOrderHash(orderHash);
    const credentials = this.requireCredentials();
    const token = await this.exchangeJwt(credentials);
    const get: VenueRead = (path) => this.venueJson('GET', path, credentials.apiKey, token);
    return (await this.lookupOrder(get, hash, protocol)).row;
  }

  private async lookupOrder(get: VenueRead, hash: string, protocol?: Protocol) {
    const hashLower = hash.toLowerCase();
    for (const book of protocol ? [protocol] : (['LEGACY', 'PREDICT'] as const)) {
      const path = book === 'PREDICT' ? '/v2/orders' : PREDICTFUN_ORDER_PATH;
      let raw: unknown;
      try {
        raw = await get(path + '/' + encodeURIComponent(hash));
      } catch (error) {
        if (!protocol && book === 'LEGACY' && error instanceof NetworkError && error.status === 404)
          continue;
        throw error;
      }
      const envelope = asRecord(raw);
      if (
        !protocol &&
        book === 'LEGACY' &&
        (envelope?.success === false || envelope?.data === null)
      )
        continue;
      const data = asRecord(envelope?.data);
      const order = book === 'PREDICT' ? data : asRecord(data?.order);
      if (
        envelope?.success !== true ||
        !data ||
        typeof order?.hash !== 'string' ||
        order.hash.toLowerCase() !== hashLower
      ) {
        throw invalidResponse(
          'predict.fun order response was incomplete or returned a mismatched hash',
        );
      }
      const row = normalizePredictfunOrder(data);
      if (!row) throw invalidResponse('predict.fun order response omitted required order fields');
      return { book, row };
    }
    throw invalidResponse('predict.fun order was not found');
  }

  /** Query the venue's discounted fee estimate with price and shares in wei. */
  async estimatePredictFee(query: FeeQuery) {
    const credentials = this.requireCredentials();
    return estimateFee(
      async (path) =>
        this.venueJson('GET', path, credentials.apiKey, await this.exchangeJwt(credentials)),
      query,
    );
  }

  /** Build unsigned BNB Mainnet calldata. A sell never needs operator approval. */
  predictApproval(action: ApprovalAction, allowance?: bigint) {
    return predictApproval(PREDICTFUN_USDT_BSC, action, allowance);
  }

  /** Explicit opt-in only. This grants the migrator access to all positions on this legacy contract. */
  migrationApproval(legacyConditionalTokens: string) {
    return migrationApproval(legacyConditionalTokens);
  }

  /** Predict book removal does not invalidate the signed order on-chain. */
  async cancelOrder(orderId: string, protocol?: Protocol) {
    const byHash = typeof orderId === 'string' && DIGEST_RE.test(orderId);
    if (protocol === 'PREDICT' || (protocol === undefined && (byHash || validOrderId(orderId)))) {
      const { path, body } = removal(orderId);
      const credentials = this.requireCredentials();
      const token = await this.exchangeJwt(credentials);
      if (!protocol) {
        const get: VenueRead = (path) => this.venueJson('GET', path, credentials.apiKey, token);
        if (byHash) {
          protocol = (await this.lookupOrder(get, orderId)).book;
        } else {
          // Decimal ids can collide. Never send a removal to both books or guess on a partial read.
          const legacy = await this.fetchOrders(get, 'LEGACY', true);
          const predict = await this.fetchOrders(get, 'PREDICT', true);
          const inLegacy = legacy.some((row) => row.orderId === orderId);
          const inPredict = predict.some((row) => row.orderId === orderId);
          if (inLegacy === inPredict)
            throw invalidResponse(
              'predict.fun cannot identify a unique open order. Specify the protocol',
            );
          protocol = inPredict ? 'PREDICT' : 'LEGACY';
        }
      }
      if (protocol === 'PREDICT') {
        return removalResult(
          await this.venueJson('POST', path, credentials.apiKey, token, body),
          orderId,
        );
      }
    }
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

  /** Return both protocol histories, newest first. Fail explicitly on incomplete pagination. */
  async fetchActivity(): Promise<PredictfunActivity[]> {
    const credentials = this.requireCredentials();
    const token = await this.exchangeJwt(credentials);
    const events: PredictfunActivity[] = [];
    for (const protocol of ['LEGACY', 'PREDICT'] as const) {
      const cursors = new Set<string>();
      const seen = new Set<string>();
      const occurrences = new Map<string, number>();
      let after: string | undefined;
      do {
        const path = protocol === 'LEGACY' ? '/v1/account/activity' : '/v2/account/activity';
        const query = buildQuery({ first: ORDER_PAGE_SIZE, after });
        const page = asRecord(
          await this.venueJson('GET', path + '?' + query, credentials.apiKey, token),
        );
        if (page?.success !== true || !Array.isArray(page.data))
          throw invalidResponse('Invalid predict.fun activity page');
        for (const value of page.data) {
          const row = normalizePredictfunActivity(value, protocol, occurrences);
          if (row === undefined) continue;
          if (!row) throw invalidResponse('Invalid predict.fun activity event');
          if (!seen.has(row.eventId)) events.push(row);
          seen.add(row.eventId);
        }
        if (page.cursor == null) break;
        if (
          typeof page.cursor !== 'string' ||
          !page.cursor.trim() ||
          page.cursor.length > 1024 ||
          cursors.has(page.cursor)
        )
          throw invalidResponse('Incomplete predict.fun activity pagination');
        after = page.cursor;
        cursors.add(after);
      } while (after);
    }
    if (events.length <= 1) return events;
    const stamped = new Array<{ event: PredictfunActivity; ts: number }>(events.length);
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i]!;
      stamped[i] = { event, ts: Date.parse(event.createdAt) };
    }
    stamped.sort((a, b) => b.ts - a.ts);
    for (let i = 0; i < stamped.length; i += 1) {
      events[i] = stamped[i]!.event;
    }
    return events;
  }

  async fetchMyTrades() {
    const activity = await this.fetchActivity();
    const fills: NonNullable<PredictfunActivity['fill']>[] = [];
    for (let i = 0; i < activity.length; i += 1) {
      const fill = activity[i]!.fill;
      if (fill) fills.push(fill);
    }
    return fills;
  }

  private async fetchOrders(
    get: VenueRead,
    protocol: Protocol,
    requireComplete = false,
  ): Promise<AccountOpenOrderRow[]> {
    const rows: AccountOpenOrderRow[] = [];
    const seenOrderIds = new Set<string>();
    const seenCursors = new Set<string>();
    let after: string | undefined;

    for (let page = 0; page < ORDER_MAX_PAGES && rows.length < ORDER_MAX_ROWS; page++) {
      const query = buildQuery({ first: ORDER_PAGE_SIZE, after, status: 'OPEN' });
      const raw = await get(
        `${protocol === 'PREDICT' ? '/v2/orders' : PREDICTFUN_ORDER_PATH}?${query}`,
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
        const normalized = normalizePredictfunOrder(value as PredictfunOrderData);
        if (
          requireComplete &&
          (!normalized || (protocol === 'PREDICT' ? !value.positionId : !asRecord(value.order)))
        )
          throw invalidResponse('Invalid predict.fun open order during cancellation');
        if (!normalized || seenOrderIds.has(normalized.orderId)) continue;
        seenOrderIds.add(normalized.orderId);
        rows.push(normalized);
        if (rows.length >= ORDER_MAX_ROWS) break;
      }

      const nextCursor = typeof envelope.cursor === 'string' ? envelope.cursor : undefined;
      if (
        requireComplete &&
        (envelope.data.length > ORDER_PAGE_SIZE ||
          (nextCursor &&
            (page + 1 === ORDER_MAX_PAGES ||
              seenCursors.has(nextCursor) ||
              !envelope.data.length ||
              rows.length >= ORDER_MAX_ROWS)))
      )
        throw invalidResponse('Incomplete predict.fun order pagination during cancellation');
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

    return rows;
  }

  private async marketTokenMapping(
    marketId: number,
  ): Promise<
    PredictfunMarketTokenMapping | { protocol: 'PREDICT'; market: Record<string, unknown> }
  > {
    const cached = this.marketTokenMappings.get(marketId);
    if (cached) {
      // Re-insert so the Map's insertion order tracks recency (true LRU).
      this.marketTokenMappings.delete(marketId);
      this.marketTokenMappings.set(marketId, cached);
      return cached;
    }
    const credentials = this.requireCredentials();
    const { market, protocol } = await readMarket(marketId, (path) =>
      this.venueJson('GET', path, credentials.apiKey),
    );
    if (protocol === 'PREDICT') return { protocol, market };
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
    if (market.categorySlug === undefined) this.rememberMarketTokenMapping(marketId, mapping);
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
    if (this.#credentials?.apiKey && this.#credentials.privateKey) return this.#credentials;
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: 'predictfun apiKey and privateKey are required for owner requests',
      retryable: false,
      exchange: 'predictfun',
    });
  }

  private requireWallet(privateKey: string): Wallet {
    if (this.#wallet) return this.#wallet;
    try {
      this.#wallet = new Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`);
      return this.#wallet;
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

// --- Wave 3 Direct zero-hop adapter ---

const PREDICTFUN_MIN_LIMIT_SHARES_ATOMS = 10_000_000_000_000_000n;
const MAX_SUBMITTED_BINDINGS = 1_024;
const MAX_DIRECT_DECIMAL_LEN = 80;
const DIRECT_PLAIN_DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const DIRECT_PRIVATE_KEY_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const DIRECT_TOKEN_RE = /^[!-~]{1,2048}$/;
const AVG_RECONCILE_TOLERANCE_WEI = 1_000_000_000_000n; // 1e-6 precision tolerance
const TOP_EXEC_PRICE_KEYS = [
  'avgPrice',
  'avgExecutionPrice',
  'executionPrice',
  'fillPrice',
] as const;
const FILL_PRICE_KEYS = [
  'price',
  'executionPrice',
  'avgPrice',
  'fillPrice',
  'avgExecutionPrice',
] as const;
const FILL_SIZE_KEYS = ['size', 'quantity', 'contracts', 'shares'] as const;
const SUCCESS_FLAG_KEYS = ['success', 'ok'] as const;
const ORDER_ID_KEYS = ['orderId', 'id'] as const;
const ORDER_HASH_KEYS = ['orderHash', 'hash'] as const;
const EXCHANGE_KEYS = ['verifyingContract', 'exchangeAddress'] as const;
const TX_HASH_KEYS = ['transactionsHashes', 'transactionHashes', 'txHashes'] as const;
const FILL_ARRAY_KEYS = ['fills', 'matches'] as const;
const CANCELED_KEYS = ['canceled', 'cancelled'] as const;

const POSITIVE_SETTLEMENT_STATUSES = new Set([
  'CONFIRMED',
  'SETTLED',
  'SETTLING',
  'MINED',
  'FINALIZED',
  'ONCHAIN_CONFIRMED',
  'MATCHED',
  'FILLED',
  'PARTIALLY_FILLED',
  'EXECUTED',
]);
const NEGATIVE_SETTLEMENT_STATUSES = new Set([
  'NONE',
  'UNSETTLED',
  'CANCELLED',
  'CANCELED',
  'FAILED',
  'REVERTED',
  'REJECTED',
  'EXPIRED',
  'INVALIDATED',
]);
const DIRECT_REJECT_STATUSES = new Set(['rejected', 'failed', 'invalid']);
const DIRECT_CANCEL_STATUSES = new Set(['canceled', 'cancelled', 'removed', 'invalidated']);
const DIRECT_ACTIVE_STATUSES = new Set([
  'open',
  'acked',
  'live',
  'pending',
  'new',
  'delayed',
  'unmatched',
]);
const DIRECT_FILL_REQUIRED_STATUSES = new Set([
  'matched',
  'filled',
  'partially_filled',
  'partially-filled',
]);
const DIRECT_TERMINAL_ORDER_STATUSES = new Set(['canceled', 'cancelled', 'expired']);
const DIRECT_CANCEL_FAIL_STATUSES = new Set([
  'open',
  'acked',
  'live',
  'pending',
  'new',
  'delayed',
  'unmatched',
  'filled',
  'matched',
  'partially_filled',
  'partially-filled',
  'rejected',
  'failed',
  'invalid',
  'expired',
]);

export interface PredictfunCtfOrderDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}

export interface PredictfunCtfOrderInput {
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
  side: 0 | 1;
  signatureType: 0 | 2;
}

export interface PredictfunCtfOrderSignOutput {
  digest: string;
  signature: string;
  signer: string;
}

export interface PredictfunCtfOrderSigner {
  readonly closed: boolean;
  readonly address: string;
  close(): void;
  signOrder(
    domain: PredictfunCtfOrderDomain,
    order: PredictfunCtfOrderInput,
  ): PredictfunCtfOrderSignOutput;
}

export type PredictfunCtfOrderSignerCtor = new (secretKey: Uint8Array) => PredictfunCtfOrderSigner;

export interface PredictfunDirectAdapterOptions {
  /** Venue origin override (defaults to PREDICTFUN_API_URL). Loopback http allowed for tests. */
  origin?: string;
  /** Predict.fun API key sent in `x-api-key`. */
  apiKey: string;
  /** Predict.fun session bearer JWT sent in `Authorization: Bearer ...`. */
  authToken: string;
  /** EOA maker/signer address matching `privateKeyHex` or `nativeSigner`. */
  address: string;
  /** 32-byte hex private key (optional only when borrowing a `nativeSigner` instance). */
  privateKeyHex?: string;
  /** Must equal PREDICTFUN_CHAIN_ID (56). */
  chainId?: number;
  builder?: string;
  selfTradePrevention?: Prevention;
  /** Routed Predict orders use the caller's price bound, with no additional slippage. */
  timeInForce?: 'GTD' | 'IOC' | 'FOK';
  /** Default order expiration in unix seconds (defaults to PREDICTFUN_DEFAULT_EXPIRATION). */
  expirationSec?: number;
  /** Default post-only flag for LIMIT orders (default false). */
  isPostOnly?: boolean;
  /** Default yield-bearing flag for LEGACY orders when spec.extra omits it (default false). */
  isYieldBearing?: boolean;
  /** Taker address (defaults to ZERO_ADDRESS). */
  taker?: string;
  /** Clock override for deterministic tests. */
  nowMs?: () => number;
  /**
   * Native signer override:
   * - instance: borrowed (not closed on adapter.close()).
   * - constructor: instantiated with a 32-byte key copy and owned (closed on adapter.close()).
   * - false: force pure-JS ethers SigningKey fallback.
   * - undefined: auto-discover `@predictefy/exec-core-node` `CtfOrderSigner` (ABI-validated),
   *   falling back cleanly to ethers when unavailable.
   */
  nativeSigner?: PredictfunCtfOrderSigner | PredictfunCtfOrderSignerCtor | false;
}

interface ExactDecimal {
  readonly units: bigint;
  readonly scale: number;
  readonly text: string;
}

interface SubmittedPredictfunBinding {
  readonly orderId: string;
  readonly marketId: string;
  readonly outcomeId: string;
  readonly side: 'buy' | 'sell';
  readonly limitPriceWei: bigint;
  readonly sizeWei: bigint;
  readonly collateralWei: bigint;
  readonly pricePerShare: string;
  readonly salt: string;
  readonly signature: string;
  readonly digest: string;
  readonly maker: string;
  readonly signer: string;
  readonly taker: string;
  readonly tokenId: string;
  readonly makerAmount: string;
  readonly takerAmount: string;
  readonly expiration: string;
  readonly nonce: string;
  readonly feeRateBps: string;
  readonly sideNum: 0 | 1;
  readonly signatureType: 0;
  readonly verifyingContract: string;
}

interface ParsedExecutionEvidence {
  readonly contractsGross?: ExactDecimal;
  readonly filledQuantity?: ExactDecimal;
  readonly amountFilledWei?: bigint;
  readonly usdGross?: ExactDecimal;
  readonly avgPrice?: ExactDecimal;
  readonly matched?: boolean;
  readonly settlementStatus?: string;
  readonly txHashes: readonly string[];
  readonly fills: readonly {
    readonly fillId: string;
    readonly size: ExactDecimal;
    readonly price: ExactDecimal;
  }[];
  readonly hasPositiveFillOrSpend: boolean;
  readonly hasConfirmedSettlement: boolean;
}

function isPredictfunDirectId(value: unknown): value is string {
  return (
    directValidId(value) &&
    value !== '.' &&
    value !== '..' &&
    !SURROGATE_RE.test(value) &&
    !WHITESPACE_RE.test(value)
  );
}

function resolvePredictfunDirectOrigin(raw = PREDICTFUN_API_URL): string {
  directCheck(typeof raw === 'string' && raw.length > 0 && raw.length <= 512);
  const url = new URL(raw);
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  directCheck(url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
  directCheck(raw === url.origin || raw === url.origin + '/');
  return url.origin;
}

function isKnownPredictfunExchange(address: string): boolean {
  return PREDICTFUN_KNOWN_EXCHANGES_LOWER.has(address.toLowerCase());
}

function isNativeCtfSignerInstance(value: unknown): value is PredictfunCtfOrderSigner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return (
    typeof Reflect.get(value, 'signOrder') === 'function' &&
    typeof Reflect.get(value, 'close') === 'function' &&
    typeof Reflect.get(value, 'address') === 'string' &&
    typeof Reflect.get(value, 'closed') === 'boolean'
  );
}

function resolveNativeCtfOrderSignerCtor(addon: unknown): PredictfunCtfOrderSignerCtor | undefined {
  if (!addon || typeof addon !== 'object' || Array.isArray(addon)) return undefined;
  try {
    const ctor = Reflect.get(addon, 'CtfOrderSigner');
    if (typeof ctor !== 'function') return undefined;
    const proto = Reflect.get(ctor, 'prototype');
    if (
      !proto ||
      typeof proto !== 'object' ||
      typeof Reflect.get(proto, 'signOrder') !== 'function' ||
      typeof Reflect.get(proto, 'close') !== 'function'
    ) {
      return undefined;
    }
    return ctor as PredictfunCtfOrderSignerCtor;
  } catch {
    return undefined;
  }
}

// --- Pure exact decimal math helpers (no boundary I/O) ---

function parseNonNegExactDecimal(value: unknown): ExactDecimal {
  let text: string;
  if (typeof value === 'number') {
    directCheck(Number.isFinite(value) && value >= 0);
    text = plainDecimal(value);
  } else if (typeof value === 'string') {
    directCheck(value.length > 0 && value.length <= MAX_DIRECT_DECIMAL_LEN);
    text = value;
  } else {
    throw Error('Invalid venue response');
  }
  directCheck(text.length <= MAX_DIRECT_DECIMAL_LEN && DIRECT_PLAIN_DECIMAL_RE.test(text));
  const dot = text.indexOf('.');
  const scale = dot < 0 ? 0 : text.length - dot - 1;
  directCheck(scale <= 18);
  const units = BigInt(dot < 0 ? text : text.slice(0, dot) + text.slice(dot + 1));
  return { units, scale, text };
}

function compareExactDecimal(a: ExactDecimal, b: ExactDecimal): number {
  const scale = Math.max(a.scale, b.scale);
  const au = a.units * pow10BigInt(scale - a.scale);
  const bu = b.units * pow10BigInt(scale - b.scale);
  return au < bu ? -1 : au > bu ? 1 : 0;
}

function eqExactDecimal(a: ExactDecimal, b: ExactDecimal): boolean {
  return compareExactDecimal(a, b) === 0;
}

function exactDecimalToWei(value: ExactDecimal): bigint {
  return value.units * pow10BigInt(18 - value.scale);
}

function absDiffBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a - b : b - a;
}

function parseExactUint256String(value: unknown): string {
  if (typeof value === 'number') {
    directCheck(Number.isSafeInteger(value) && value >= 0);
    return String(value);
  }
  directCheck(typeof value === 'string' && value.length > 0 && value.length <= 78);
  directCheck(UINT_RE.test(value));
  const parsed = BigInt(value);
  directCheck(parsed < UINT256_LIMIT);
  return parsed.toString();
}

function parseExactWeiUint256(value: unknown): bigint {
  if (typeof value === 'number') {
    directCheck(Number.isSafeInteger(value) && value >= 0);
    return BigInt(value);
  }
  directCheck(typeof value === 'string' && value.length > 0 && value.length <= 78);
  directCheck(UINT_RE.test(value));
  const parsed = BigInt(value);
  directCheck(parsed < UINT256_LIMIT);
  return parsed;
}

function checkDenseArray(value: unknown): readonly unknown[] {
  directCheck(Array.isArray(value));
  for (let i = 0; i < value.length; i += 1) {
    directCheck(i in value);
  }
  return value;
}

function singleConsistentField<T>(
  sources: readonly Record<string, unknown>[],
  key: string,
  parse: (raw: unknown) => T,
  equal: (a: T, b: T) => boolean = (a, b) => a === b,
): T | undefined {
  let found: T | undefined;
  let hasFound = false;
  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i]!;
    if (!Object.hasOwn(src, key)) continue;
    const raw = src[key];
    if (raw === undefined || raw === null) continue;
    const parsed = parse(raw);
    if (hasFound) {
      directCheck(equal(found!, parsed));
    } else {
      found = parsed;
      hasFound = true;
    }
  }
  return found;
}

function singleConsistentValue<T>(
  sources: readonly Record<string, unknown>[],
  keys: readonly string[],
  parse: (raw: unknown) => T,
  equal: (a: T, b: T) => boolean = (a, b) => a === b,
): T | undefined {
  let found: T | undefined;
  let hasFound = false;
  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i]!;
    for (let k = 0; k < keys.length; k += 1) {
      const key = keys[k]!;
      if (!Object.hasOwn(src, key)) continue;
      const raw = src[key];
      if (raw === undefined || raw === null) continue;
      const parsed = parse(raw);
      if (hasFound) {
        directCheck(equal(found!, parsed));
      } else {
        found = parsed;
        hasFound = true;
      }
    }
  }
  return found;
}

function parseCanonicalOptionalBoolean(raw: unknown): boolean {
  directCheck(typeof raw === 'boolean');
  return raw;
}

function parseCanonicalOptionalString(raw: unknown): string {
  directCheck(typeof raw === 'string' && raw.length > 0 && raw.length <= 256);
  directCheck(raw.trim() === raw && !CONTROL_OR_FORMAT_RE.test(raw));
  return raw;
}

function parseUpperOptionalString(raw: unknown): string {
  return parseCanonicalOptionalString(raw).toUpperCase();
}

function parseSideValue(raw: unknown): 0 | 1 {
  if (raw === 0 || raw === '0') return 0;
  if (raw === 1 || raw === '1') return 1;
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase();
    if (lower === 'buy') return 0;
    if (lower === 'sell') return 1;
  }
  throw Error('Invalid venue response');
}

function parsePositiveAddress(raw: unknown): string {
  directCheck(typeof raw === 'string' && isAddress(raw));
  return getAddress(raw);
}

function parseDigestValue(raw: unknown): string {
  directCheck(typeof raw === 'string' && DIGEST_RE.test(raw));
  return raw.toLowerCase();
}

function parseSignatureValue(raw: unknown): string {
  directCheck(typeof raw === 'string' && SIGNATURE_RE.test(raw));
  return raw.toLowerCase();
}

function parseIdValue(raw: unknown): string {
  if (typeof raw === 'number') {
    directCheck(Number.isSafeInteger(raw) && raw >= 0);
    return String(raw);
  }
  directCheck(isPredictfunDirectId(raw));
  return raw;
}

function collectReceiptSources(body: Record<string, unknown>): Record<string, unknown>[] {
  if (body.data !== undefined && body.data !== null) {
    directCheck(directRecord(body.data));
  }
  const data = asRecord(body.data);
  if (body.order !== undefined && body.order !== null) {
    directCheck(directRecord(body.order));
  }
  if (data && data.order !== undefined && data.order !== null) {
    directCheck(directRecord(data.order));
  }
  const dataOrder = asRecord(data?.order);
  const bodyOrder = asRecord(body.order);
  // Never silently drop body.order when both data.order and body.order exist.
  if (dataOrder && bodyOrder) {
    directCheck(equalCanonicalJson(dataOrder, bodyOrder));
  }
  const sources: Record<string, unknown>[] = [body];
  if (data) sources.push(data);
  if (dataOrder) sources.push(dataOrder);
  if (bodyOrder) sources.push(bodyOrder);
  return sources;
}

function parseConsistentSuccessFlag(
  sources: readonly Record<string, unknown>[],
): boolean | undefined {
  for (const src of sources) {
    for (const key of SUCCESS_FLAG_KEYS) {
      if (Object.hasOwn(src, key) && src[key] !== undefined) {
        directCheck(typeof src[key] === 'boolean');
      }
    }
  }
  return singleConsistentValue(sources, SUCCESS_FLAG_KEYS, parseCanonicalOptionalBoolean);
}

function parseDirectPredictfunOrderParams(
  order: Readonly<DirectOrder>,
  spec: MarketExecutionSpec,
  salt: number,
  maker: string,
  taker: string,
  expiration: number,
  chainId: number,
  isPostOnly: boolean,
  defaultIsYieldBearing = false,
): {
  domain: PredictfunCtfOrderDomain;
  ctfOrder: PredictfunCtfOrderInput;
  pricePerShare: string;
  priceWei: bigint;
  sizeWei: bigint;
  collateralWei: bigint;
  isPostOnly: boolean;
} {
  directCheck(
    directRecord(order) &&
      directRecord(spec) &&
      isPredictfunDirectId(order.id) &&
      isPredictfunDirectId(order.marketId) &&
      isPredictfunDirectId(order.outcomeId) &&
      (order.side === 'buy' || order.side === 'sell') &&
      Number.isSafeInteger(salt) &&
      salt >= 0 &&
      spec.version === 1 &&
      spec.venue === 'predictfun' &&
      spec.marketId === order.marketId &&
      spec.outcomeId === order.outcomeId &&
      typeof spec.negRisk === 'boolean' &&
      Number.isSafeInteger(spec.feeRateBps) &&
      spec.feeRateBps >= 0 &&
      spec.feeRateBps <= 10_000 &&
      Number.isFinite(order.price) &&
      order.price > 0 &&
      order.price < 1 &&
      Number.isFinite(order.size) &&
      order.size > 0 &&
      chainId === PREDICTFUN_CHAIN_ID,
  );

  const rawYb = spec.extra?.isYieldBearing;
  const rawYbs = spec.extra?.is_yield_bearing;
  if (rawYb !== undefined) directCheck(typeof rawYb === 'boolean');
  if (rawYbs !== undefined) directCheck(typeof rawYbs === 'boolean');
  if (rawYb !== undefined && rawYbs !== undefined) directCheck(rawYb === rawYbs);
  const isYieldBearing = rawYb ?? rawYbs ?? defaultIsYieldBearing;
  const verifyingContract = predictfunExchangeAddress(spec.negRisk, isYieldBearing);
  directCheck(isKnownPredictfunExchange(verifyingContract));
  if (spec.exchangeContract !== null) {
    directCheck(isAddress(spec.exchangeContract));
    const specExchange = getAddress(spec.exchangeContract);
    directCheck(isKnownPredictfunExchange(specExchange) && specExchange === verifyingContract);
  }

  const rawTokCamel = spec.extra?.tokenId;
  const rawTokSnake = spec.extra?.token_id;
  if (rawTokCamel !== undefined && rawTokSnake !== undefined) {
    directCheck(rawTokCamel === rawTokSnake);
  }
  const rawTokenId = rawTokCamel ?? rawTokSnake ?? order.outcomeId;
  directCheck(typeof rawTokenId === 'string' && UINT_RE.test(rawTokenId));
  const tokenIdBig = BigInt(rawTokenId);
  directCheck(tokenIdBig > 0n && tokenIdBig < UINT256_LIMIT);
  const tokenId = tokenIdBig.toString();

  const tickDec = parseNonNegExactDecimal(spec.tickSize);
  const tickWei = exactDecimalToWei(tickDec);
  directCheck(tickWei > 0n && tickWei < ONE_ETHER);
  const minSizeDec = parseNonNegExactDecimal(spec.minOrderSize);
  const minSizeWei = exactDecimalToWei(minSizeDec);
  directCheck(minSizeWei > 0n);

  const parsedPrice = parseIntentDecimal(order.price);
  const parsedSize = parseIntentDecimal(order.size);
  directCheck(parsedPrice?.units != null && parsedSize?.units != null);
  const priceWei = parsedPrice.units;
  const sizeWei = parsedSize.units;
  directCheck(
    priceWei > 0n &&
      priceWei < ONE_ETHER &&
      priceWei % tickWei === 0n &&
      sizeWei >= minSizeWei &&
      sizeWei >= PREDICTFUN_MIN_LIMIT_SHARES_ATOMS,
  );
  // Refuse silent precision truncation so the signed order always matches caller intent exactly.
  directCheck(
    priceWei === retainSignificantDigits(priceWei, 3) &&
      sizeWei === retainSignificantDigits(sizeWei, 5),
  );
  const isBuy = order.side === 'buy';
  if (isBuy) {
    // Predict.fun rejects LIMIT BUY unless pricePerShare * takerAmount divides evenly by 1e18.
    directCheck((priceWei * sizeWei) % ONE_ETHER === 0n);
  }
  const collateralWei = (priceWei * sizeWei) / ONE_ETHER;
  directCheck(collateralWei > 0n && collateralWei < sizeWei);
  const makerAmount = (isBuy ? collateralWei : sizeWei).toString();
  const takerAmount = (isBuy ? sizeWei : collateralWei).toString();
  directCheck(respectsLimit(isBuy, priceWei, { makerAmount, takerAmount }));

  const domain: PredictfunCtfOrderDomain = {
    name: PREDICTFUN_DOMAIN_NAME,
    version: PREDICTFUN_DOMAIN_VERSION,
    chainId: PREDICTFUN_CHAIN_ID,
    verifyingContract,
  };
  const ctfOrder: PredictfunCtfOrderInput = {
    salt: String(salt),
    maker,
    signer: maker,
    taker,
    tokenId,
    makerAmount,
    takerAmount,
    expiration: String(expiration),
    nonce: '0',
    feeRateBps: String(spec.feeRateBps),
    side: isBuy ? 0 : 1,
    signatureType: 0,
  };
  return {
    domain,
    ctfOrder,
    pricePerShare: priceWei.toString(),
    priceWei,
    sizeWei,
    collateralWei,
    isPostOnly,
  };
}

function validateEchoedIdentity(
  sources: readonly Record<string, unknown>[],
  order: Readonly<DirectOrder> | undefined,
  binding: SubmittedPredictfunBinding | undefined,
): { venueOrderId?: string; orderHash?: string } {
  const venueOrderId = singleConsistentValue(sources, ORDER_ID_KEYS, parseIdValue);
  const orderHash = singleConsistentValue(sources, ORDER_HASH_KEYS, parseDigestValue);
  const echoedSalt = singleConsistentField(sources, 'salt', parseExactUint256String);
  const echoedSignature = singleConsistentField(sources, 'signature', parseSignatureValue);
  const echoedMaker = singleConsistentField(sources, 'maker', parsePositiveAddress);
  const echoedSigner = singleConsistentField(sources, 'signer', parsePositiveAddress);
  const echoedTaker = singleConsistentField(sources, 'taker', parsePositiveAddress);
  const echoedTokenId = singleConsistentField(sources, 'tokenId', parseExactUint256String);
  const echoedMakerAmount = singleConsistentField(sources, 'makerAmount', parseExactUint256String);
  const echoedTakerAmount = singleConsistentField(sources, 'takerAmount', parseExactUint256String);
  const echoedExpiration = singleConsistentField(sources, 'expiration', parseExactUint256String);
  const echoedNonce = singleConsistentField(sources, 'nonce', parseExactUint256String);
  const echoedFeeRateBps = singleConsistentField(sources, 'feeRateBps', parseExactUint256String);
  const echoedSide = singleConsistentField(sources, 'side', parseSideValue);
  const echoedSigType = singleConsistentField(sources, 'signatureType', parseExactUint256String);
  const echoedExchange = singleConsistentValue(sources, EXCHANGE_KEYS, parsePositiveAddress);
  const echoedChainId = singleConsistentField(sources, 'chainId', parseExactUint256String);
  const echoedMarketId = singleConsistentField(sources, 'marketId', parseIdValue);
  const echoedOutcomeId = singleConsistentField(sources, 'outcomeId', parseIdValue);
  const echoedStrategy = singleConsistentField(sources, 'strategy', parseUpperOptionalString);
  const echoedPricePerShare = singleConsistentField(
    sources,
    'pricePerShare',
    parseExactUint256String,
  );

  if (echoedSigType !== undefined) directCheck(echoedSigType === '0');
  if (echoedChainId !== undefined) directCheck(echoedChainId === String(PREDICTFUN_CHAIN_ID));
  if (echoedExchange !== undefined) directCheck(isKnownPredictfunExchange(echoedExchange));
  if (echoedStrategy !== undefined) directCheck(echoedStrategy === 'LIMIT');

  if (order) {
    if (echoedSide !== undefined) directCheck(echoedSide === (order.side === 'buy' ? 0 : 1));
    if (echoedMarketId !== undefined) directCheck(echoedMarketId === order.marketId);
    if (echoedOutcomeId !== undefined) directCheck(echoedOutcomeId === order.outcomeId);
  }

  if (binding) {
    if (echoedSalt !== undefined) directCheck(echoedSalt === binding.salt);
    if (echoedSignature !== undefined) directCheck(echoedSignature === binding.signature);
    if (orderHash !== undefined) directCheck(orderHash === binding.digest);
    if (echoedMaker !== undefined) directCheck(echoedMaker === binding.maker);
    if (echoedSigner !== undefined) directCheck(echoedSigner === binding.signer);
    if (echoedTaker !== undefined) directCheck(echoedTaker === binding.taker);
    if (echoedTokenId !== undefined) directCheck(echoedTokenId === binding.tokenId);
    if (echoedMakerAmount !== undefined) directCheck(echoedMakerAmount === binding.makerAmount);
    if (echoedTakerAmount !== undefined) directCheck(echoedTakerAmount === binding.takerAmount);
    if (echoedExpiration !== undefined) directCheck(echoedExpiration === binding.expiration);
    if (echoedNonce !== undefined) directCheck(echoedNonce === binding.nonce);
    if (echoedFeeRateBps !== undefined) directCheck(echoedFeeRateBps === binding.feeRateBps);
    if (echoedSide !== undefined) directCheck(echoedSide === binding.sideNum);
    if (echoedExchange !== undefined) directCheck(echoedExchange === binding.verifyingContract);
    if (echoedPricePerShare !== undefined) {
      directCheck(echoedPricePerShare === binding.pricePerShare);
    }
  }
  return { venueOrderId, orderHash };
}

function parseExecutionEvidence(
  sources: readonly Record<string, unknown>[],
  fallbackFillId: string | undefined,
): ParsedExecutionEvidence {
  const contractsGross = singleConsistentField(
    sources,
    'contractsGross',
    parseNonNegExactDecimal,
    eqExactDecimal,
  );
  const filledQuantity = singleConsistentField(
    sources,
    'filledQuantity',
    parseNonNegExactDecimal,
    eqExactDecimal,
  );
  const amountFilledWei = singleConsistentField(sources, 'amountFilled', parseExactWeiUint256);
  const usdGross = singleConsistentField(
    sources,
    'usdGross',
    parseNonNegExactDecimal,
    eqExactDecimal,
  );
  const avgPrice = singleConsistentValue(
    sources,
    TOP_EXEC_PRICE_KEYS,
    parseNonNegExactDecimal,
    eqExactDecimal,
  );
  const matched = singleConsistentField(sources, 'matched', parseCanonicalOptionalBoolean);
  const settlementStatus = singleConsistentField(
    sources,
    'settlementStatus',
    parseUpperOptionalString,
  );

  // Reject contradictory or unknown settlement status values.
  if (settlementStatus !== undefined) {
    directCheck(
      POSITIVE_SETTLEMENT_STATUSES.has(settlementStatus) ||
        NEGATIVE_SETTLEMENT_STATUSES.has(settlementStatus) ||
        settlementStatus === 'PENDING' ||
        settlementStatus === 'SUBMITTED',
    );
  }

  let txHashes: string[] = [];
  let hasTxHashes = false;
  for (let s = 0; s < sources.length; s += 1) {
    const src = sources[s]!;
    for (let k = 0; k < TX_HASH_KEYS.length; k += 1) {
      const key = TX_HASH_KEYS[k]!;
      if (!Object.hasOwn(src, key) || src[key] === undefined || src[key] === null) continue;
      const arr = checkDenseArray(src[key]).map((item) => parseCanonicalOptionalString(item));
      if (hasTxHashes) {
        directCheck(
          arr.length === txHashes.length && arr.every((value, idx) => value === txHashes[idx]),
        );
      } else {
        txHashes = arr;
        hasTxHashes = true;
      }
    }
  }

  const parsedFills: { fillId: string; size: ExactDecimal; price: ExactDecimal }[] = [];
  const seenFillIds = new Set<string>();
  let hasFillArray = false;
  for (let s = 0; s < sources.length; s += 1) {
    const src = sources[s]!;
    for (let k = 0; k < FILL_ARRAY_KEYS.length; k += 1) {
      const key = FILL_ARRAY_KEYS[k]!;
      if (!Object.hasOwn(src, key) || src[key] === undefined || src[key] === null) continue;
      const arr = checkDenseArray(src[key]);
      if (hasFillArray) {
        // Disallow conflicting separate fills and matches arrays on one receipt.
        directCheck(arr.length === parsedFills.length);
        for (let i = 0; i < arr.length; i += 1) {
          const item = asRecord(arr[i]);
          directCheck(item !== null);
          const itemArr = [item];
          const itemSize = singleConsistentValue(
            itemArr,
            FILL_SIZE_KEYS,
            parseNonNegExactDecimal,
            eqExactDecimal,
          );
          const itemPrice = singleConsistentValue(
            itemArr,
            FILL_PRICE_KEYS,
            parseNonNegExactDecimal,
            eqExactDecimal,
          );
          directCheck(itemSize !== undefined && itemPrice !== undefined);
          directCheck(
            compareExactDecimal(itemSize, parsedFills[i]!.size) === 0 &&
              compareExactDecimal(itemPrice, parsedFills[i]!.price) === 0,
          );
        }
        continue;
      }
      hasFillArray = true;
      for (let i = 0; i < arr.length; i += 1) {
        const item = asRecord(arr[i]);
        directCheck(item !== null);
        const itemArr = [item];
        const size = singleConsistentValue(
          itemArr,
          FILL_SIZE_KEYS,
          parseNonNegExactDecimal,
          eqExactDecimal,
        );
        const price = singleConsistentValue(
          itemArr,
          FILL_PRICE_KEYS,
          parseNonNegExactDecimal,
          eqExactDecimal,
        );
        directCheck(size !== undefined && price !== undefined);
        directCheck(size.units > 0n && price.units > 0n);
        const priceWei = exactDecimalToWei(price);
        directCheck(priceWei > 0n && priceWei <= ONE_ETHER);
        const rawId = item.fillId ?? item.id ?? item.matchId ?? item.tradeId ?? item.txHash;
        const fillId =
          rawId === undefined && fallbackFillId !== undefined
            ? `${fallbackFillId}:${i}`
            : parseIdValue(rawId);
        directCheck(!seenFillIds.has(fillId));
        seenFillIds.add(fillId);
        parsedFills.push({ fillId, size, price });
      }
    }
  }

  const hasPositiveContracts = contractsGross !== undefined && contractsGross.units > 0n;
  const hasPositiveFilledQty = filledQuantity !== undefined && filledQuantity.units > 0n;
  const hasPositiveAmountFilled = amountFilledWei !== undefined && amountFilledWei > 0n;
  const hasPositiveUsdGross = usdGross !== undefined && usdGross.units > 0n;
  const hasPositiveAvgPrice = avgPrice !== undefined && avgPrice.units > 0n;
  const hasConfirmedSettlement =
    settlementStatus !== undefined && POSITIVE_SETTLEMENT_STATUSES.has(settlementStatus);
  const hasPositiveFillOrSpend =
    hasPositiveContracts ||
    hasPositiveFilledQty ||
    hasPositiveAmountFilled ||
    hasPositiveUsdGross ||
    hasPositiveAvgPrice ||
    parsedFills.length > 0 ||
    matched === true ||
    txHashes.length > 0 ||
    hasConfirmedSettlement;

  // Never report executed trades or positive spend when settlement failed or is negative.
  if (settlementStatus !== undefined && NEGATIVE_SETTLEMENT_STATUSES.has(settlementStatus)) {
    directCheck(!hasPositiveFillOrSpend);
  }
  // Never treat contractsGross === 0, filledQuantity === 0, or usdGross === 0 as "no fill"
  // when any other indicator reports positive fill, spend, match, or settlement.
  if (contractsGross !== undefined && contractsGross.units === 0n) {
    directCheck(!hasPositiveFillOrSpend);
  }
  if (filledQuantity !== undefined && filledQuantity.units === 0n) {
    directCheck(!hasPositiveFillOrSpend);
  }
  if (usdGross !== undefined && usdGross.units === 0n) {
    directCheck(!hasPositiveFillOrSpend);
  }
  if (amountFilledWei !== undefined && amountFilledWei === 0n) {
    directCheck(!hasPositiveFillOrSpend);
  }
  if (matched === false) {
    directCheck(!hasPositiveFillOrSpend);
  }
  if (contractsGross !== undefined && filledQuantity !== undefined) {
    directCheck(compareExactDecimal(contractsGross, filledQuantity) === 0);
  }
  if (amountFilledWei !== undefined && filledQuantity !== undefined) {
    directCheck(amountFilledWei === exactDecimalToWei(filledQuantity));
  }
  if (amountFilledWei !== undefined && contractsGross !== undefined) {
    directCheck(amountFilledWei === exactDecimalToWei(contractsGross));
  }

  return {
    contractsGross,
    filledQuantity,
    amountFilledWei,
    usdGross,
    avgPrice,
    matched,
    settlementStatus,
    txHashes,
    fills: parsedFills,
    hasPositiveFillOrSpend,
    hasConfirmedSettlement,
  };
}

function reconcileOrderFills(
  evidence: ParsedExecutionEvidence,
  venueOrderId: string,
  side: 'buy' | 'sell' | undefined,
  limitPriceWei: bigint | undefined,
  submittedSizeWei: bigint | undefined,
): { fills: Fill[]; totalFilledWei: bigint } {
  const checkPriceAgainstLimit = (priceWei: bigint) => {
    directCheck(priceWei > 0n && priceWei <= ONE_ETHER);
    if (limitPriceWei !== undefined && side !== undefined) {
      directCheck(side === 'buy' ? priceWei <= limitPriceWei : priceWei >= limitPriceWei);
    }
  };
  // Exact cross-multiplied notional check: zero upward slack on usdGross / contractsGross.
  const checkNotionalAgainstLimit = (actualUsdWei: bigint, totalSizeWei: bigint) => {
    directCheck(actualUsdWei > 0n && actualUsdWei <= totalSizeWei);
    if (limitPriceWei !== undefined && side !== undefined) {
      const actualScaled = actualUsdWei * ONE_ETHER;
      const limitScaled = limitPriceWei * totalSizeWei;
      directCheck(side === 'buy' ? actualScaled <= limitScaled : actualScaled >= limitScaled);
    }
  };

  if (evidence.fills.length > 0) {
    let totalSizeWei = 0n;
    let totalNotionalWei = 0n; // sum(priceWei * sizeWei)
    const out: Fill[] = [];
    for (const fill of evidence.fills) {
      const sizeWei = exactDecimalToWei(fill.size);
      const priceWei = exactDecimalToWei(fill.price);
      directCheck(sizeWei > 0n);
      // Validate EVERY individual priced fill against the submitted limit, not just the average.
      checkPriceAgainstLimit(priceWei);
      totalSizeWei += sizeWei;
      totalNotionalWei += priceWei * sizeWei;
      const sizeNum = Number(fill.size.text);
      const priceNum = Number(fill.price.text);
      directCheck(
        Number.isFinite(sizeNum) &&
          sizeNum > 0 &&
          sizeNum <= Number.MAX_SAFE_INTEGER &&
          Number.isFinite(priceNum) &&
          priceNum > 0 &&
          priceNum <= 1,
      );
      out.push({ fillId: fill.fillId, size: sizeNum, price: priceNum });
    }
    directCheck(totalSizeWei > 0n);
    if (submittedSizeWei !== undefined) directCheck(totalSizeWei <= submittedSizeWei);
    if (evidence.contractsGross !== undefined) {
      directCheck(totalSizeWei === exactDecimalToWei(evidence.contractsGross));
    }
    if (evidence.filledQuantity !== undefined) {
      directCheck(totalSizeWei === exactDecimalToWei(evidence.filledQuantity));
    }
    if (evidence.amountFilledWei !== undefined) {
      directCheck(totalSizeWei === evidence.amountFilledWei);
    }
    const weightedAvgWei = totalNotionalWei / totalSizeWei;
    checkPriceAgainstLimit(weightedAvgWei);
    if (evidence.avgPrice !== undefined) {
      const avgWei = exactDecimalToWei(evidence.avgPrice);
      checkPriceAgainstLimit(avgWei);
      directCheck(absDiffBigInt(avgWei, weightedAvgWei) <= AVG_RECONCILE_TOLERANCE_WEI);
    }
    if (evidence.usdGross !== undefined) {
      const expectedUsdWei = totalNotionalWei / ONE_ETHER;
      const actualUsdWei = exactDecimalToWei(evidence.usdGross);
      directCheck(absDiffBigInt(actualUsdWei, expectedUsdWei) <= AVG_RECONCILE_TOLERANCE_WEI);
      checkNotionalAgainstLimit(actualUsdWei, totalSizeWei);
    }
    return { fills: out, totalFilledWei: totalSizeWei };
  }

  const sizeWei =
    evidence.filledQuantity !== undefined
      ? exactDecimalToWei(evidence.filledQuantity)
      : evidence.contractsGross !== undefined
        ? exactDecimalToWei(evidence.contractsGross)
        : (evidence.amountFilledWei ?? 0n);

  if (sizeWei === 0n) {
    directCheck(!evidence.hasPositiveFillOrSpend);
    return { fills: [], totalFilledWei: 0n };
  }

  directCheck(sizeWei > 0n);
  if (submittedSizeWei !== undefined) directCheck(sizeWei <= submittedSizeWei);

  let execPriceWei: bigint;
  let execPriceNum: number;
  if (evidence.avgPrice !== undefined) {
    execPriceWei = exactDecimalToWei(evidence.avgPrice);
    execPriceNum = Number(evidence.avgPrice.text);
    if (evidence.usdGross !== undefined) {
      const expectedUsdWei = (execPriceWei * sizeWei) / ONE_ETHER;
      const actualUsdWei = exactDecimalToWei(evidence.usdGross);
      directCheck(absDiffBigInt(actualUsdWei, expectedUsdWei) <= AVG_RECONCILE_TOLERANCE_WEI);
      checkNotionalAgainstLimit(actualUsdWei, sizeWei);
    }
  } else if (evidence.usdGross !== undefined && evidence.usdGross.units > 0n) {
    const usdWei = exactDecimalToWei(evidence.usdGross);
    checkNotionalAgainstLimit(usdWei, sizeWei);
    execPriceWei = (usdWei * ONE_ETHER) / sizeWei;
    execPriceNum = Number(execPriceWei) / 1e18;
  } else {
    // Limit price alone is never evidence of execution price.
    throw Error('Invalid venue response');
  }

  checkPriceAgainstLimit(execPriceWei);
  const sizeNum = Number(sizeWei) / 1e18;
  directCheck(
    Number.isFinite(sizeNum) &&
      sizeNum > 0 &&
      sizeNum <= Number.MAX_SAFE_INTEGER &&
      Number.isFinite(execPriceNum) &&
      execPriceNum > 0 &&
      execPriceNum <= 1,
  );
  return {
    fills: [{ fillId: evidence.txHashes[0] ?? venueOrderId, size: sizeNum, price: execPriceNum }],
    totalFilledWei: sizeWei,
  };
}

// With these codes the order can be live, or nobody knows. Same list as the Python SDK.
const PREDICTFUN_UNCLEAR_ERRORS: ReadonlySet<unknown> = new Set([
  'create_order_duplicate_order',
  'create_order_contract_order_filled_or_cancelled',
  'internal_server_error',
  'bad_gateway',
  'service_unavailable',
]);

function parseDirectPredictfunOrderReceipt(
  body: Record<string, unknown>,
  refused: boolean,
  order: Readonly<DirectOrder> | undefined,
  binding: SubmittedPredictfunBinding | undefined,
): OrderResult {
  const sources = collectReceiptSources(body);

  directCheck(typeof body.success === 'boolean');
  const success = parseConsistentSuccessFlag(sources);
  directCheck(success === body.success);
  const statusRaw = singleConsistentField(sources, 'status', parseCanonicalOptionalString);
  const status = statusRaw?.toLowerCase();
  const canceledFlag = singleConsistentValue(sources, CANCELED_KEYS, parseCanonicalOptionalBoolean);
  let hasError = false;
  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i]!;
    if (Object.hasOwn(src, 'error') && src.error !== undefined && src.error !== null) {
      hasError = true;
      directCheck(typeof src.error === 'string' && src.error.trim().length > 0);
    }
  }

  // Always verify echoed identity (including exact signature and salt) BEFORE returning on
  // either rejected or accepted/filled paths.
  const identity = validateEchoedIdentity(sources, order, binding);
  const evidence = parseExecutionEvidence(sources, identity.venueOrderId);

  const isRejected =
    body.success === false || (status !== undefined && DIRECT_REJECT_STATUSES.has(status));

  const hasPendingSettlement =
    evidence.settlementStatus === 'PENDING' || evidence.settlementStatus === 'SUBMITTED';

  if (isRejected) {
    directCheck(body.success === false && !PREDICTFUN_UNCLEAR_ERRORS.has(body.error));
    directCheck(!refused || typeof body.error === 'string');
    directCheck(status === undefined || DIRECT_REJECT_STATUSES.has(status));
    directCheck(canceledFlag !== true);
    directCheck(identity.venueOrderId === undefined);
    // Fail closed if ANY spend, fill, match, txHash, or positive/pending settlement is present.
    directCheck(
      !evidence.hasPositiveFillOrSpend && !evidence.hasConfirmedSettlement && !hasPendingSettlement,
    );
    return { accepted: false };
  }

  // success === true path: reject contradictory error or cancel flags.
  directCheck(!refused && !hasError);
  // The venue uses other codes, such as DUPLICATE, for orders that this request did not create.
  const code = asRecord(body.data)?.code;
  directCheck(code === undefined || code === 'OK');
  const side = order?.side ?? binding?.side;
  const parsedOrderPrice = order ? parseIntentDecimal(order.price) : null;
  const limitPriceWei = binding?.limitPriceWei ?? parsedOrderPrice?.units ?? undefined;
  const parsedOrderSize = order ? parseIntentDecimal(order.size) : null;
  const submittedSizeWei = binding?.sizeWei ?? parsedOrderSize?.units ?? undefined;

  if (status !== undefined && DIRECT_TERMINAL_ORDER_STATUSES.has(status)) {
    if (status === 'canceled' || status === 'cancelled') directCheck(canceledFlag !== false);
    if (!evidence.hasPositiveFillOrSpend) {
      directCheck(
        !evidence.hasConfirmedSettlement && !hasPendingSettlement && evidence.matched !== true,
      );
      return { accepted: false };
    }
    directCheck(directValidId(identity.venueOrderId));
    const reconciled = reconcileOrderFills(
      evidence,
      identity.venueOrderId,
      side,
      limitPriceWei,
      submittedSizeWei,
    );
    return { accepted: true, venueOrderId: identity.venueOrderId, fills: reconciled.fills };
  }

  directCheck(canceledFlag !== true);
  directCheck(directValidId(identity.venueOrderId));
  directCheck(
    status === undefined ||
      DIRECT_ACTIVE_STATUSES.has(status) ||
      DIRECT_FILL_REQUIRED_STATUSES.has(status),
  );

  const reconciled = reconcileOrderFills(
    evidence,
    identity.venueOrderId,
    side,
    limitPriceWei,
    submittedSizeWei,
  );

  if (status === 'filled') {
    directCheck(reconciled.fills.length > 0);
    if (submittedSizeWei !== undefined) {
      directCheck(reconciled.totalFilledWei === submittedSizeWei);
    }
  } else if (status === 'partially_filled' || status === 'partially-filled') {
    directCheck(reconciled.fills.length > 0);
    if (submittedSizeWei !== undefined) {
      directCheck(reconciled.totalFilledWei < submittedSizeWei);
    }
  } else if (status === 'matched') {
    directCheck(reconciled.fills.length > 0);
  }

  return reconciled.fills.length > 0
    ? { accepted: true, venueOrderId: identity.venueOrderId, fills: reconciled.fills }
    : { accepted: true, venueOrderId: identity.venueOrderId };
}

function parseCancelIdList(
  sources: readonly Record<string, unknown>[],
  field: 'removed' | 'noop',
): readonly string[] | undefined {
  let result: string[] | undefined;
  for (const src of sources) {
    if (!Object.hasOwn(src, field) || src[field] === undefined || src[field] === null) continue;
    const raw = checkDenseArray(src[field]);
    const list: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      const id = parseIdValue(item);
      directCheck(!seen.has(id));
      seen.add(id);
      list.push(id);
    }
    if (result !== undefined) {
      directCheck(
        result.length === list.length && result.every((entry, idx) => entry === list[idx]),
      );
    } else {
      result = list;
    }
  }
  return result;
}

function parseDirectPredictfunCancelReceipt(
  body: Record<string, unknown>,
  expectedOrderId: string | undefined,
): boolean {
  directCheck(isPredictfunDirectId(expectedOrderId));
  const sources = collectReceiptSources(body);

  const success = parseConsistentSuccessFlag(sources);
  const canceledFlag = singleConsistentValue(sources, CANCELED_KEYS, parseCanonicalOptionalBoolean);
  const statusRaw = singleConsistentField(sources, 'status', parseCanonicalOptionalString);
  const status = statusRaw?.toLowerCase();
  const echoedOrderId = singleConsistentValue(sources, ORDER_ID_KEYS, parseIdValue);
  if (echoedOrderId !== undefined) {
    directCheck(echoedOrderId === expectedOrderId);
  }

  let hasError = false;
  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i]!;
    if (Object.hasOwn(src, 'error') && src.error !== undefined && src.error !== null) {
      hasError = true;
      directCheck(typeof src.error === 'string' && src.error.trim().length > 0);
    }
  }

  // ALWAYS check execution and settlement consistency even when canceled === true and status is omitted.
  const evidence = parseExecutionEvidence(sources, expectedOrderId);
  const hasPendingSettlement =
    evidence.settlementStatus === 'PENDING' || evidence.settlementStatus === 'SUBMITTED';
  directCheck(
    !evidence.hasPositiveFillOrSpend && !evidence.hasConfirmedSettlement && !hasPendingSettlement,
  );

  const removed = parseCancelIdList(sources, 'removed');
  const noop = parseCancelIdList(sources, 'noop');
  const inRemoved = removed !== undefined && removed.includes(expectedOrderId);
  const inNoop = noop !== undefined && noop.includes(expectedOrderId);
  directCheck(!(inRemoved && inNoop));

  const isCanceledStatus = status !== undefined && DIRECT_CANCEL_STATUSES.has(status);
  const isFailStatus = status !== undefined && DIRECT_CANCEL_FAIL_STATUSES.has(status);
  if (status !== undefined) directCheck(isCanceledStatus || isFailStatus);

  if (hasError) {
    // Reject contradictory error fields alongside any confirmation signal.
    directCheck(success !== true && canceledFlag !== true && !isCanceledStatus && !inRemoved);
    return false;
  }

  if (inRemoved) {
    directCheck(success === true && canceledFlag !== false && !isFailStatus);
    // Off-chain orderbook removal leaves the signed CTF order executable on-chain.
    throw Error('Invalid venue response');
  }

  if (inNoop) {
    directCheck(canceledFlag !== true && !isCanceledStatus);
    return false;
  }

  if (canceledFlag === true || isCanceledStatus) {
    directCheck(success !== false && canceledFlag !== false && !isFailStatus);
    // Single-order cancel confirmation requires an explicit orderId match.
    directCheck(echoedOrderId === expectedOrderId);
    // HTTP receipts cannot prove on-chain CTFExchange.cancelOrders nonce invalidation.
    throw Error('Invalid venue response');
  }

  if (success === false || canceledFlag === false || isFailStatus) {
    return false;
  }

  if (removed !== undefined || noop !== undefined) {
    // Definite remove response where our orderId was absent from removed[].
    return false;
  }

  throw Error('Invalid venue response');
}

/**
 * Zero-hop Predict.fun adapter for DirectSession across all 4 verified BNB Mainnet CTF-Exchange
 * contracts (CTF, NegRisk, YieldBearing, YieldBearingNegRisk). Auto-discovers native
 * `@predictefy/exec-core-node` `CtfOrderSigner` (ABI-validated), falling back cleanly to ethers
 * when unavailable, and wipes secret key bytes on `close()`.
 */
export class PredictfunDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'predictfun';
  readonly origin: string;
  readonly #address: string;
  readonly #taker: string;
  readonly #chainId: number;
  readonly #expirationSec: number;
  readonly #isPostOnly: boolean;
  readonly #isYieldBearing: boolean;
  readonly #now: () => number;
  readonly #submitted = new Map<string, SubmittedPredictfunBinding>();
  readonly #predictSubmitted = new Map<
    string,
    { hash: string; salt: string; order: DirectOrder }
  >();
  readonly #predictIds = new Set<string>();
  #routed = false;
  readonly #builder?: string;
  readonly #prevention?: Prevention;
  readonly #timeInForce: 'GTD' | 'IOC' | 'FOK';
  readonly #predictExpiration?: number;
  #apiKey = '';
  #authToken = '';
  #key = Buffer.alloc(32);
  #signingKey?: SigningKey;
  #native?: PredictfunCtfOrderSigner;
  #owned = false;
  #closed = false;

  constructor(options: PredictfunDirectAdapterOptions) {
    try {
      directCheck(directRecord(options));
      const {
        apiKey,
        authToken,
        address,
        privateKeyHex,
        chainId = PREDICTFUN_CHAIN_ID,
        expirationSec = PREDICTFUN_DEFAULT_EXPIRATION,
        isPostOnly = false,
        isYieldBearing = false,
        taker = ZERO_ADDRESS,
        nativeSigner,
        nowMs = Date.now,
      } = options;
      this.origin = resolvePredictfunDirectOrigin(options.origin);
      directCheck(typeof nowMs === 'function');
      this.#now = nowMs;
      directCheck(typeof apiKey === 'string' && DIRECT_TOKEN_RE.test(apiKey));
      directCheck(typeof authToken === 'string' && DIRECT_TOKEN_RE.test(authToken));
      this.#apiKey = apiKey;
      this.#authToken = authToken;
      directCheck(typeof address === 'string' && isAddress(address));
      this.#address = getAddress(address);
      directCheck(typeof taker === 'string' && isAddress(taker));
      this.#taker = getAddress(taker);
      directCheck(chainId === PREDICTFUN_CHAIN_ID);
      this.#chainId = chainId;
      directCheck(Number.isSafeInteger(expirationSec) && expirationSec > 0);
      this.#expirationSec = expirationSec;
      this.#timeInForce = options.timeInForce ?? 'GTD';
      this.#predictExpiration = options.expirationSec;
      this.#builder = options.builder;
      this.#prevention = options.selfTradePrevention;
      directCheck(typeof isPostOnly === 'boolean');
      this.#isPostOnly = isPostOnly;
      directCheck(typeof isYieldBearing === 'boolean');
      this.#isYieldBearing = isYieldBearing;

      const borrowedInstance =
        nativeSigner !== undefined && nativeSigner !== false && typeof nativeSigner !== 'function';
      if (borrowedInstance) {
        directCheck(isNativeCtfSignerInstance(nativeSigner));
        directCheck(
          !nativeSigner.closed &&
            isAddress(nativeSigner.address) &&
            getAddress(nativeSigner.address) === this.#address,
        );
        this.#native = nativeSigner;
        this.#owned = false;
        this.#key.fill(0);
      } else {
        directCheck(typeof privateKeyHex === 'string' && DIRECT_PRIVATE_KEY_RE.test(privateKeyHex));
        this.#key.write(privateKeyHex.slice(-64), 'hex');
        const signingKey = new SigningKey(this.#key);
        const derived = computeAddress(signingKey);
        directCheck(derived === this.#address);

        if (nativeSigner !== false) {
          const Ctor =
            typeof nativeSigner === 'function'
              ? nativeSigner
              : resolveNativeCtfOrderSignerCtor(directNativeAddon());
          if (Ctor) {
            const keyCopy = new Uint8Array(new ArrayBuffer(32));
            keyCopy.set(this.#key);
            let instance: PredictfunCtfOrderSigner;
            try {
              instance = new Ctor(keyCopy);
            } finally {
              keyCopy.fill(0);
            }
            this.#owned = true;
            this.#native = instance;
            directCheck(
              isNativeCtfSignerInstance(instance) &&
                !instance.closed &&
                isAddress(instance.address) &&
                getAddress(instance.address) === this.#address,
            );
            this.#key.fill(0);
          }
        }
        if (!this.#native) {
          this.#signingKey = signingKey;
        }
      }
    } catch {
      try {
        this.close();
      } catch {
        // Preserve sanitized construction failure without leaking native error details.
      }
      throw Error('Invalid Predict.fun credentials or options');
    }
  }

  #headers(): Record<string, string> {
    return {
      accept: 'application/json',
      'Content-Type': 'application/json',
      'x-api-key': this.#apiKey,
      Authorization: `Bearer ${this.#authToken}`,
    };
  }

  #rememberBinding(binding: SubmittedPredictfunBinding): void {
    if (!this.#submitted.has(binding.orderId) && this.#submitted.size >= MAX_SUBMITTED_BINDINGS) {
      throw Error('Predict.fun order binding capacity reached');
    }
    this.#submitted.set(binding.orderId, binding);
  }

  /** Use this adapter in a mixed-protocol DirectSession. Predict needs the ethers
   * signer (nativeSigner: false) because the native CTF type has different fields. */
  withMarketRouting(venueFetch?: typeof fetch): VenueDirectAdapter {
    this.#routed = true;
    const fetchImpl = resolveFetch(venueFetch);
    const get = async (path: string) => {
      if (this.#closed) throw Error('Predict.fun adapter closed');
      const headers = path.startsWith('/v2/') ? this.#headers() : { 'x-api-key': this.#apiKey };
      try {
        const response = await fetchImpl(this.origin + path, {
          method: 'GET',
          headers,
          redirect: 'error',
        });
        directCheck(response.ok);
        return (await response.json()) as unknown;
      } catch {
        throw invalidResponse('predict.fun routing request failed');
      }
    };
    return {
      venue: this.venue,
      origin: this.origin,
      signOrder: async (order, spec, salt) => {
        const marketId = Number(order.marketId);
        directCheck(String(marketId) === order.marketId);
        const { market, protocol } = await readMarket(marketId, get);
        if (protocol === 'LEGACY') {
          directCheck(this.#timeInForce === 'GTD');
          return this.signOrder(order, spec, salt);
        }
        directCheck(
          !this.#native &&
            !this.#closed &&
            this.#taker === ZERO_ADDRESS &&
            spec.version === 1 &&
            spec.venue === this.venue &&
            spec.marketId === order.marketId &&
            spec.outcomeId === order.outcomeId &&
            isPredictfunDirectId(order.id) &&
            isPredictfunDirectId(order.outcomeId) &&
            (spec.exchangeContract === null || getAddress(spec.exchangeContract) === EXCHANGE) &&
            (order.side === 'buy' || order.side === 'sell') &&
            Number.isSafeInteger(salt) &&
            salt >= 0 &&
            Number.isFinite(order.price) &&
            Number.isFinite(order.size),
        );
        const rawTokCamel = spec.extra?.tokenId;
        const rawTokSnake = spec.extra?.token_id;
        if (rawTokCamel !== undefined && rawTokSnake !== undefined) {
          directCheck(rawTokCamel === rawTokSnake);
        }
        const tokenId = rawTokCamel ?? rawTokSnake ?? order.outcomeId;
        directCheck(typeof tokenId === 'string' && positiveTokenId(tokenId));
        const price = exactDecimalToWei(parseNonNegExactDecimal(order.price));
        const size = exactDecimalToWei(parseNonNegExactDecimal(order.size));
        const tick = exactDecimalToWei(parseNonNegExactDecimal(spec.tickSize));
        const minimum = exactDecimalToWei(parseNonNegExactDecimal(spec.minOrderSize));
        directCheck(tick > 0n && price % tick === 0n && minimum > 0n && size >= minimum);
        const collateral = (price * size) / ONE_ETHER;
        const isBuy = order.side === 'buy';
        const now = Math.floor(this.#now() / 1000);
        const prepared = preparePredictOrder(
          {
            maker: this.#address,
            positionId: resolvePosition(market, tokenId),
            salt: String(salt),
            makerAmount: String(isBuy ? collateral : size),
            takerAmount: String(isBuy ? size : collateral),
            isBuy,
            price: String(price),
            timeInForce: this.#timeInForce,
            expiration:
              this.#predictExpiration ?? now + (this.#timeInForce === 'GTD' ? 30 * 86400 : 300),
            isPostOnly: this.#isPostOnly,
            builder: this.#builder,
            selfTradePrevention: this.#prevention,
          },
          market,
          now,
        );
        await prepared.requiredCollateral(get);
        directCheck(
          !this.#closed &&
            this.#predictSubmitted.size + this.#submitted.size < MAX_SUBMITTED_BINDINGS &&
            !this.#submitted.has(order.id) &&
            !this.#predictSubmitted.has(order.id),
        );
        const signingKey = this.#signingKey;
        directCheck(signingKey !== undefined);
        const signature = signingKey.sign(prepared.hash).serialized;
        const body = JSON.stringify(prepared.payload(signature));
        this.#predictSubmitted.set(order.id, {
          hash: prepared.hash,
          salt: prepared.salt,
          order: { ...order },
        });
        return { path: '/v2/orders', method: 'POST', headers: this.#headers(), body };
      },
      parseOrder: (response, order) => this.parseOrder(response, order),
      signCancel: (id) => this.signCancel(id),
      parseCancel: (response, id) => this.parseCancel(response, id),
      releaseUnsentOrder: (order, salt) => this.releaseUnsentOrder(order, salt),
    };
  }

  /** Release an unsent binding when DirectSession aborts before dispatching the request. */
  releaseUnsentOrder(order: Readonly<DirectOrder>, salt: number): void {
    if (!order || typeof order.id !== 'string' || !Number.isSafeInteger(salt) || salt < 0) return;
    const saltText = String(salt);
    const legacy = this.#submitted.get(order.id);
    if (legacy && legacy.salt === saltText) {
      this.#submitted.delete(order.id);
    }
    const predict = this.#predictSubmitted.get(order.id);
    if (predict && predict.salt === saltText) {
      this.#predictSubmitted.delete(order.id);
    }
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Predict.fun adapter closed');
    try {
      directCheck(
        !this.#predictSubmitted.has(order.id) &&
          (spec.extra?.protocol === undefined || spec.extra.protocol === 'LEGACY'),
      );
      const prepared = parseDirectPredictfunOrderParams(
        order,
        spec,
        salt,
        this.#address,
        this.#taker,
        this.#expirationSec,
        this.#chainId,
        this.#isPostOnly,
        this.#isYieldBearing,
      );
      if (!this.#submitted.has(order.id) && this.#submitted.size >= MAX_SUBMITTED_BINDINGS) {
        throw Error('Predict.fun order binding capacity reached');
      }
      const message = { ...prepared.ctfOrder };
      const expectedDigest = hashPredictfunOrder(prepared.domain.verifyingContract, message);
      let signature: string;
      if (this.#native) {
        const out = this.#native.signOrder(prepared.domain, prepared.ctfOrder);
        if (this.#closed) throw Error('Predict.fun adapter closed');
        directCheck(
          directRecord(out) &&
            typeof out.digest === 'string' &&
            DIGEST_RE.test(out.digest) &&
            out.digest.toLowerCase() === expectedDigest.toLowerCase() &&
            typeof out.signature === 'string' &&
            SIGNATURE_RE.test(out.signature) &&
            typeof out.signer === 'string' &&
            isAddress(out.signer) &&
            getAddress(out.signer) === this.#address,
        );
        const recovered = verifyTypedData(
          prepared.domain,
          ETHERS_PREDICTFUN_ORDER_TYPES,
          message,
          out.signature,
        );
        directCheck(getAddress(recovered) === this.#address);
        signature = out.signature;
      } else {
        const signingKey = this.#signingKey;
        directCheck(signingKey !== undefined);
        signature = signingKey.sign(expectedDigest).serialized;
        if (this.#closed) throw Error('Predict.fun adapter closed');
        directCheck(
          SIGNATURE_RE.test(signature) &&
            getAddress(recoverAddress(expectedDigest, signature)) === this.#address,
        );
      }

      if (this.#closed) throw Error('Predict.fun adapter closed');
      this.#rememberBinding({
        orderId: order.id,
        marketId: order.marketId,
        outcomeId: order.outcomeId,
        side: order.side,
        limitPriceWei: prepared.priceWei,
        sizeWei: prepared.sizeWei,
        collateralWei: prepared.collateralWei,
        pricePerShare: prepared.pricePerShare,
        salt: prepared.ctfOrder.salt,
        signature: signature.toLowerCase(),
        digest: expectedDigest.toLowerCase(),
        maker: prepared.ctfOrder.maker,
        signer: prepared.ctfOrder.signer,
        taker: prepared.ctfOrder.taker,
        tokenId: prepared.ctfOrder.tokenId,
        makerAmount: prepared.ctfOrder.makerAmount,
        takerAmount: prepared.ctfOrder.takerAmount,
        expiration: prepared.ctfOrder.expiration,
        nonce: prepared.ctfOrder.nonce,
        feeRateBps: prepared.ctfOrder.feeRateBps,
        sideNum: prepared.ctfOrder.side,
        signatureType: 0,
        verifyingContract: prepared.domain.verifyingContract,
      });

      const body = JSON.stringify({
        data: {
          pricePerShare: prepared.pricePerShare,
          strategy: 'LIMIT',
          ...(prepared.isPostOnly ? { isPostOnly: true } : {}),
          order: {
            ...prepared.ctfOrder,
            signature,
          },
        },
      });
      return {
        method: 'POST' as const,
        path: PREDICTFUN_ORDER_PATH,
        headers: this.#headers(),
        body,
      };
    } catch (error) {
      if (this.#closed) throw Error('Predict.fun adapter closed');
      if (error instanceof Error && error.message === 'Predict.fun adapter closed') throw error;
      throw Error('Predict.fun order signing failed');
    }
  }

  parseOrder(response: VenueResponse, order?: Readonly<DirectOrder>): OrderResult {
    if (this.#closed) throw Error('Predict.fun adapter closed');
    // Predict.fun refuses an order with HTTP 4xx, for example when the collateral is too low.
    const { body, refused } = directRefusableReceipt(response);
    const binding =
      order && typeof order.id === 'string' ? this.#submitted.get(order.id) : undefined;
    const predict = order && this.#predictSubmitted.get(order.id);
    try {
      if (predict) {
        directCheck(equalCanonicalJson(order, predict.order));
        if (body.success === false) {
          directCheck(
            typeof body.error === 'string' &&
              !PREDICTFUN_UNCLEAR_ERRORS.has(body.error) &&
              body.data == null,
          );
          this.#predictSubmitted.delete(predict.order.id);
          return { accepted: false };
        }
        directCheck(!refused);
        const venueOrderId = predictReceipt(body, predict.hash);
        this.#predictSubmitted.delete(predict.order.id);
        if (this.#predictIds.size >= MAX_SUBMITTED_BINDINGS)
          this.#predictIds.delete(this.#predictIds.values().next().value!);
        this.#predictIds.add(venueOrderId);
        return { accepted: true, venueOrderId };
      }
      directCheck(binding !== undefined);
      const result = parseDirectPredictfunOrderReceipt(body, refused, order, binding);
      if (this.#closed) throw Error('Predict.fun adapter closed');
      this.#submitted.delete(binding.orderId);
      return result;
    } catch (error) {
      if (this.#closed) throw Error('Predict.fun adapter closed');
      if (predict) {
        // Direct orders have no hosted execution id. Reconcile using the signed salt.
        const unknown = outcomeUnknown(error, '', predict.salt);
        if (unknown) throw unknown;
      }
      throw Error('Invalid venue response');
    }
  }

  /** Only remove orders known to have been placed on the Predict book (or recovered 64-bit
   *  Predict order IDs on a routed adapter, or an explicit protocol override). */
  signCancel(venueOrderId: string, protocol?: Protocol) {
    if (this.#closed) throw Error('Predict.fun adapter closed');
    try {
      directCheck(isPredictfunDirectId(venueOrderId));
      directCheck(protocol === undefined || protocol === 'LEGACY' || protocol === 'PREDICT');
      const isPredict =
        protocol === 'PREDICT' ||
        (protocol === undefined &&
          (this.#predictIds.has(venueOrderId) || (this.#routed && isPredictOrderId(venueOrderId))));
      if (isPredict) {
        const { path, body } = removal(venueOrderId);
        if (!this.#predictIds.has(venueOrderId)) {
          if (this.#predictIds.size >= MAX_SUBMITTED_BINDINGS) {
            this.#predictIds.delete(this.#predictIds.values().next().value!);
          }
          this.#predictIds.add(venueOrderId);
        }
        return {
          method: 'POST' as const,
          path,
          body: JSON.stringify(body),
          headers: this.#headers(),
        };
      }
      const now = this.#now();
      directCheck(Number.isSafeInteger(now) && now >= 0);
    } catch (error) {
      if (this.#closed) throw Error('Predict.fun adapter closed');
      if (error instanceof Error && error.message === 'Predict.fun adapter closed') throw error;
      throw Error('Predict.fun cancel signing failed');
    }
    if (this.#closed) throw Error('Predict.fun adapter closed');
    throw unsupported(
      'cancelOrder',
      'full cancellation requires an on-chain CTFExchange.cancelOrders transaction signed and broadcast by the caller; /v1/orders/remove is only an orderbook removal',
    );
  }

  parseCancel(response: VenueResponse, venueOrderId?: string): boolean {
    if (this.#closed) throw Error('Predict.fun adapter closed');
    const isPredict = Boolean(
      venueOrderId &&
      (this.#predictIds.has(venueOrderId) || (this.#routed && isPredictOrderId(venueOrderId))),
    );
    if (isPredict) {
      const { body, refused } = directRefusableReceipt(response);
      try {
        if (body.success === false) {
          directCheck(typeof body.error === 'string' && !PREDICTFUN_UNCLEAR_ERRORS.has(body.error));
          return false;
        }
        directCheck(!refused);
        const status = removalResult(body, venueOrderId!);
        if (this.#closed) throw Error('Predict.fun adapter closed');
        if (status === 'removed') {
          this.#predictIds.delete(venueOrderId!);
          return true;
        }
        return false;
      } catch {
        if (this.#closed) throw Error('Predict.fun adapter closed');
        throw Error('Invalid venue response');
      }
    }
    const body = directReceipt(response);
    try {
      const result = parseDirectPredictfunCancelReceipt(body, venueOrderId);
      if (this.#closed) throw Error('Predict.fun adapter closed');
      return result;
    } catch {
      if (this.#closed) throw Error('Predict.fun adapter closed');
      throw Error('Invalid venue response');
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#key.fill(0);
    this.#signingKey = undefined;
    this.#apiKey = '';
    this.#authToken = '';
    this.#submitted.clear();
    this.#predictSubmitted.clear();
    this.#predictIds.clear();
    const signer = this.#native;
    this.#native = undefined;
    const owned = this.#owned;
    this.#owned = false;
    try {
      if (owned) signer?.close();
    } catch {
      throw Error('Predict.fun signer close failed');
    }
  }
}
