import {
  SigningKey,
  TypedDataEncoder,
  computeAddress,
  getAddress,
  isAddress,
  recoverAddress,
  verifyTypedData,
} from 'ethers';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  receipt as directReceipt,
  refusableReceipt as directRefusableReceipt,
} from '../direct-transport/adapters/shared.js';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { Fill } from '../direct-transport/direct-wal.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import { validId } from '../direct-transport/wal-state.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import {
  DirectExecutionOutcomeUnknownError,
  NetworkError,
  NotSupportedError,
  PredictefyError,
  ValidationError,
} from '../errors.js';
import { normalizeOpinionOrder, normalizeOpinionOrders } from '../account/normalize-opinion.js';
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
import type { OpinionVenueCredentials } from './types.js';
import { equalCanonicalJson } from './canonical-json.js';
import {
  INTENT_DECIMAL_SCALE,
  parseIntentDecimal,
  plainDecimal,
  respectsLimit,
  type IntentDecimal,
} from './lossless-decimal.js';
import { buildQuery, resolveFetch, venueTransportReason } from './shared.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

/** Fixed authenticated Opinion origin from opinion-api 0.3.1 and opinion-clob-sdk 0.6.1. */
export const OPINION_OPENAPI_URL = 'https://openapi.opinion.trade/openapi';
export const DEFAULT_OPINION_OPENAPI_URL = OPINION_OPENAPI_URL;

// Exported so the CLOB signing-envelope registry pins ONE copy of the deployed domain.
export const OPINION_CHAIN_ID = 56;
const OPINION_SERVER_BUILD_VERSION = 1;
export const OPINION_DOMAIN_NAME = 'OPINION CTF Exchange';
export const OPINION_DOMAIN_VERSION = '1';
const OPINION_PRIMARY_TYPE = 'Order';
const OPINION_ORDER_PATH = '/order';
const OPINION_CANCEL_PATH = '/order/cancel';
const OPINION_MARKET_PATH = '/market';
const OPINION_ORDER_PAGE_SIZE = 20;
const OPINION_ORDER_MAX_PAGES = 100;
/** Default LRU cap for cached market token mappings, so long-lived clients stay bounded. */
const MAX_MARKET_TOKEN_MAPPINGS = 1_000;
const OPINION_OPEN_STATUS = '1';
const OPINION_CLOSED_STATUSES = '2,3,4,5';
const OPINION_ALL_STATUSES = '1,2,3,4,5';
const UINT_RE = /^(0|[1-9]\d*)$/;
const DIGEST_RE = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const UINT256_LIMIT = 1n << 256n;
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

/** Registry-derived exchange armed by the execution route and verified on BNB Chain. */
export const OPINION_CTF_EXCHANGE = getAddress('0x5f45344126d6488025b0b84a3a8189f2487a7246');
/** Known legitimate exchange domains, membership-checked like the polymarket route's pair. The
 *  server arms exchanges via the OPINION_EXCHANGE_ADDRESSES registry (empty = fail closed); a
 *  venue exchange rotation extends this list in a release — deliberately never caller-supplied. */
export const OPINION_KNOWN_EXCHANGES = [OPINION_CTF_EXCHANGE] as const;
/** The execution route's currently armed quote token and authoritative decimals. */
export const OPINION_USDT_BSC = getAddress('0x55d398326f99059ff775485246999027b3197955');
const OPINION_CURRENCY_DECIMALS = 18;

const OPINION_BUILD_KEYS = new Set([
  'idempotencyKey',
  'intent',
  'outcome',
  'asset',
  'outcomeSide',
  'isBuy',
  'price',
  'size',
  'orderType',
  'postOnly',
  'owner',
  'safeAddress',
  'signatureType',
  'taker',
]);

/** The canonical Opinion order fields, copied from opinion-clob-sdk 0.6.1. */
export const OPINION_ORDER_TYPES = {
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

/** Full wallet-facing EIP-712 type envelope returned by the hosted builder. */
export const OPINION_EIP712_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
  ...OPINION_ORDER_TYPES,
} as const;

type EthersTypedDataTypes = Record<string, Array<{ name: string; type: string }>>;
const ETHERS_OPINION_ORDER_TYPES = OPINION_ORDER_TYPES as unknown as EthersTypedDataTypes;

interface OpinionServerOrder {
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
  signatureType: '0' | '2';
}

interface ParsedOpinionServerOrder {
  order: OpinionServerOrder;
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: string;
  };
  message: Record<string, unknown>;
  exchangeAddress: string;
  currencyAddress: string;
  currencyDecimal: number;
  marketId: number;
  orderType: 1 | 2;
  price: string;
  postOnly?: boolean;
}

export interface OpinionOrderData extends Record<string, unknown> {
  orderId?: string;
  status?: number;
  statusEnum?: string;
  marketId?: number | string;
  side?: number;
  sideEnum?: string;
  tradingMethod?: number;
  tradingMethodEnum?: string;
  outcome?: string;
  outcomeSide?: number;
  outcomeSideEnum?: string;
  price?: string;
  orderShares?: string;
  orderAmount?: string;
  filledShares?: string;
  filledAmount?: string;
  createdAt?: number;
  expiresAt?: number;
  postOnly?: boolean;
  trades?: Array<Record<string, unknown>>;
}

interface OpinionEnvelope<T> {
  code?: unknown;
  errno?: unknown;
  msg?: unknown;
  errmsg?: unknown;
  result?: T;
}

interface OpinionOrderList {
  total?: number;
  list?: OpinionOrderData[] | null;
}

interface OpinionOrderDetail {
  orderData?: OpinionOrderData;
}

interface OpinionCancelDetail {
  result?: boolean;
}

/** Exact plain fields accepted by Opinion's hosted server builder; credentials are excluded.
 *  Order expiry is set by Opinion (30 days from creation) and is deliberately not a field here. */
export interface OpinionDirectCreateOrderParams {
  idempotencyKey?: string;
  intent?: 'order';
  asset?: string | number;
  outcome?: string | number;
  outcomeSide?: 'YES' | 'NO';
  isBuy: boolean;
  /** LIMIT: required. MARKET: ignored by the venue (the wire price is always "0"). */
  price?: number | string;
  /** LIMIT: outcome shares. MARKET BUY: quote-token amount to spend. MARKET SELL: shares to sell. */
  size: number | string;
  /** Available when the deployment enables Opinion market orders. Defaults to LIMIT. */
  orderType?: 'MARKET' | 'LIMIT';
  /** LIMIT only; the venue refuses post-only on a MARKET order. */
  postOnly?: boolean;
  /** Controlling EOA and EIP-712 signer in both supported identity modes. */
  owner: string;
  /** Funds-holding Safe maker for signature type 2. */
  safeAddress?: string;
  signatureType?: 0 | 2;
  taker?: string;
}

/** Explicit user credential required by direct status and cancel calls. */
export interface OpinionAccountAuth {
  apiKey: string;
}

export interface OpinionDirectOrderSubmission {
  executionId?: string;
  orderId: string;
  status: string;
  raw: unknown;
  acknowledged: boolean;
  acknowledgmentError?: string;
}

export interface OpinionDirectCancelResult {
  orderId: string;
  canceled: boolean;
  raw: unknown;
}

export interface OpinionMarketTokenMapping {
  marketId: number;
  yesTokenId: string;
  noTokenId: string;
}

export type OpinionMarketTokenMappingResolver = (
  marketId: number,
) => Promise<OpinionMarketTokenMapping>;

export type OpinionBuildOrder = (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;

function unsupported(verb: string): NotSupportedError {
  return new NotSupportedError({
    status: 0,
    code: 'NOT_SUPPORTED',
    message: `Opinion ${verb} is served by the hosted public account path, not this owner-orders path`,
    retryable: false,
    exchange: 'opinion',
  });
}

function invalidServerOrder(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_CLOB_UNSIGNED_PAYLOAD',
    message: `Opinion server-built order ${message}`,
    retryable: false,
    exchange: 'opinion',
  });
}

function invalidResponse(message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message,
    retryable: false,
    exchange: 'opinion',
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

function openApiNetworkError(cause: unknown): NetworkError {
  const error = new NetworkError({
    status: 0,
    code: 'VENUE_NETWORK_ERROR',
    message: 'Opinion OpenAPI request failed',
    retryable: true,
    exchange: 'opinion',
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
      `Opinion did not confirm the outcome of this order (${cause}). It may already have ` +
      `reached the venue, so this call must not be retried blindly — reconcile open orders and ` +
      `fill history for client order id ${clientOrderId} first.`,
    retryable: false,
    exchange: 'opinion',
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

function orderMessage(order: OpinionServerOrder): Record<string, unknown> {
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
function parseOpinionServerOrder(unsigned: unknown): ParsedOpinionServerOrder {
  const payload = asRecord(unsigned);
  if (!payload) throw invalidServerOrder('must be an object');
  if (payload.venue !== 'opinion') throw invalidServerOrder('must declare venue opinion');
  if (payload.buildVersion !== OPINION_SERVER_BUILD_VERSION) {
    throw invalidServerOrder(`must use buildVersion ${OPINION_SERVER_BUILD_VERSION}`);
  }
  if (payload.primaryType !== OPINION_PRIMARY_TYPE) {
    throw invalidServerOrder(`must use primaryType ${OPINION_PRIMARY_TYPE}`);
  }
  if (!equalCanonicalJson(payload.types, OPINION_EIP712_TYPES)) {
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
  if (signatureType !== '0' && signatureType !== '2') {
    throw invalidServerOrder('has unsupported order.signatureType');
  }
  const order: OpinionServerOrder = {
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
  if (order.nonce !== '0' || order.feeRateBps !== '0') {
    throw invalidServerOrder('does not use the server builder nonce and fee fields');
  }
  const sameIdentity = order.maker.toLowerCase() === order.signer.toLowerCase();
  if ((order.signatureType === '0') !== sameIdentity) {
    throw invalidServerOrder('has inconsistent maker/signer identity semantics');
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
    rawDomain.name !== OPINION_DOMAIN_NAME ||
    rawDomain.version !== OPINION_DOMAIN_VERSION ||
    rawDomain.chainId !== OPINION_CHAIN_ID ||
    !OPINION_KNOWN_EXCHANGES.some(
      (known) => known.toLowerCase() === verifyingContract.toLowerCase(),
    )
  ) {
    throw invalidServerOrder('has an unrecognized EIP-712 domain');
  }
  const domain = {
    name: OPINION_DOMAIN_NAME,
    version: OPINION_DOMAIN_VERSION,
    chainId: OPINION_CHAIN_ID,
    verifyingContract,
  };

  const exchangeAddress = requiredCanonicalAddress(payload.exchangeAddress, 'exchangeAddress');
  if (exchangeAddress.toLowerCase() !== verifyingContract.toLowerCase()) {
    throw invalidServerOrder('exchangeAddress does not match the EIP-712 domain');
  }
  const currencyAddress = requiredCanonicalAddress(payload.currencyAddress, 'currencyAddress');
  if (
    currencyAddress.toLowerCase() !== OPINION_USDT_BSC.toLowerCase() ||
    payload.currencyDecimal !== OPINION_CURRENCY_DECIMALS
  ) {
    throw invalidServerOrder('has unrecognized collateral metadata');
  }
  if (!Number.isSafeInteger(payload.marketId) || Number(payload.marketId) <= 0) {
    throw invalidServerOrder('has invalid marketId');
  }
  const orderTypeValue = payload.orderType;
  if (orderTypeValue !== 1 && orderTypeValue !== 2) {
    throw invalidServerOrder('must use orderType 1 (MARKET) or 2 (LIMIT)');
  }
  const orderType = orderTypeValue as 1 | 2;
  if (orderType === 1) {
    // SDK builder mode: a MARKET order has no price and a zero taker leg.
    if (BigInt(order.makerAmount) === 0n) {
      throw invalidServerOrder('has a zero market makerAmount');
    }
    if (BigInt(order.takerAmount) !== 0n) {
      throw invalidServerOrder('market order must carry a zero takerAmount');
    }
  } else if (BigInt(order.makerAmount) === 0n || BigInt(order.takerAmount) === 0n) {
    throw invalidServerOrder('has zero makerAmount or takerAmount');
  }
  if (typeof payload.price !== 'string' || !payload.price.trim()) {
    throw invalidServerOrder('has invalid price');
  }
  if (orderType === 1 && payload.price !== '0') {
    throw invalidServerOrder('market order must use price "0"');
  }
  if (payload.postOnly !== undefined && typeof payload.postOnly !== 'boolean') {
    throw invalidServerOrder('has invalid postOnly');
  }
  if (orderType === 1 && payload.postOnly === true) {
    throw invalidServerOrder('market orders cannot use postOnly');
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
    expectedHash = TypedDataEncoder.hash(domain, ETHERS_OPINION_ORDER_TYPES, expectedMessage);
    messageHash = TypedDataEncoder.hash(domain, ETHERS_OPINION_ORDER_TYPES, message);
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
    exchangeAddress,
    currencyAddress,
    currencyDecimal: OPINION_CURRENCY_DECIMALS,
    marketId: Number(payload.marketId),
    orderType,
    price: payload.price,
    ...(payload.postOnly === undefined ? {} : { postOnly: payload.postOnly }),
  };
}

function invalidHostedBuildField(key: PropertyKey): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message: `Opinion createOrder field '${String(key)}' is not allowed; value [redacted] was not forwarded`,
    retryable: false,
    exchange: 'opinion',
  });
}

/** Opinion sets expiry itself; a caller value must never be forwarded or silently dropped. */
function expiresAtRefusal(): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message:
      "Opinion orders do not accept a caller 'expiresAt': the venue sets order expiry (30 days from creation); omit the field",
    retryable: false,
    exchange: 'opinion',
  });
}

/** Copy only documented plain-order fields across the hosted Predictefy boundary. */
function opinionHostedBuildRequest(
  params: OpinionDirectCreateOrderParams,
): ExecClobBuildOrderParams {
  // Keep a runtime guard for untyped JavaScript callers even though the interface no longer
  // declares the field. This refusal happens before any hosted request.
  if (Object.hasOwn(params, 'expiresAt')) throw expiresAtRefusal();
  const unexpected = Reflect.ownKeys(params).find((key) => !OPINION_BUILD_KEYS.has(String(key)));
  if (unexpected !== undefined) throw invalidHostedBuildField(unexpected);
  return {
    venue: 'opinion',
    ...(params.idempotencyKey === undefined ? {} : { idempotencyKey: params.idempotencyKey }),
    ...(params.intent === undefined ? {} : { intent: params.intent }),
    ...(params.asset === undefined ? {} : { asset: params.asset }),
    ...(params.outcome === undefined ? {} : { outcome: params.outcome }),
    ...(params.outcomeSide === undefined ? {} : { outcomeSide: params.outcomeSide }),
    isBuy: params.isBuy,
    price: params.price,
    size: params.size,
    ...(params.orderType === undefined ? {} : { orderType: params.orderType }),
    ...(params.postOnly === undefined ? {} : { postOnly: params.postOnly }),
    owner: params.owner,
    ...(params.safeAddress === undefined ? {} : { safeAddress: params.safeAddress }),
    ...(params.signatureType === undefined ? {} : { signatureType: params.signatureType }),
    ...(params.taker === undefined ? {} : { taker: params.taker }),
  };
}

function intentDecimal(value: unknown, field: string): IntentDecimal {
  const parsed = parseIntentDecimal(value);
  if (parsed) return parsed;
  throw invalidServerOrder(`does not match original order intent for ${field}`);
}

function intentUint(value: unknown, field: string): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && UINT_RE.test(value.trim())) {
    return BigInt(value.trim()).toString();
  }
  throw invalidServerOrder(`does not match original order intent for ${field}`);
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

function parseOpinionMarketTokenMapping(value: unknown): OpinionMarketTokenMapping | null {
  const mapping = asRecord(value);
  if (!mapping || !Number.isSafeInteger(mapping.marketId) || Number(mapping.marketId) <= 0) {
    return null;
  }
  const yesTokenId = positiveTokenId(mapping.yesTokenId);
  const noTokenId = positiveTokenId(mapping.noTokenId);
  if (!yesTokenId || !noTokenId || yesTokenId === noTokenId) return null;
  return { marketId: Number(mapping.marketId), yesTokenId, noTokenId };
}

async function resolveOpinionMarketTokenMapping(
  source: OpinionMarketTokenMapping | OpinionMarketTokenMappingResolver | undefined,
  marketId: number,
): Promise<OpinionMarketTokenMapping> {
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
  const mapping = parseOpinionMarketTokenMapping(raw);
  if (!mapping) throw invalidServerOrder('has an invalid verified market mapping');
  if (mapping.marketId !== marketId) {
    throw invalidServerOrder('verified market mapping does not match order marketId');
  }
  return mapping;
}

function amountToWei(amount: number, decimals: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw invalidServerOrder('does not match original order intent for size or amounts');
  }
  const parts = amount.toString().split('.');
  if (parts.length > 2 || parts[0]!.includes('e') || parts[0]!.includes('E')) {
    throw invalidServerOrder('does not match original order intent for size or amounts');
  }
  const fraction = (parts[1] ?? '').padEnd(decimals, '0').slice(0, decimals);
  const value = BigInt(`${parts[0]}${fraction}`);
  if (value <= 0n) {
    throw invalidServerOrder('does not match original order intent for size or amounts');
  }
  return value;
}

/** Ported from the execution builder and opinion-clob-sdk 0.6.1 fraction arithmetic. */
function roundedOpinionAmounts(
  isBuy: boolean,
  size: number,
  price: number,
): { makerAmount: string; takerAmount: string } {
  if (price <= 0 || price >= 1 || size <= 0) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  const priceNumerator = BigInt(Math.round(Number(price.toFixed(6)) * 1_000_000));
  const priceDenominator = 1_000_000n;
  if (priceNumerator <= 0n || priceNumerator >= priceDenominator) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  const requestedMakerAmount = amountToWei(isBuy ? size * price : size, OPINION_CURRENCY_DECIMALS);
  const factor = isBuy
    ? requestedMakerAmount / priceNumerator
    : requestedMakerAmount / priceDenominator;
  if (factor === 0n) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  return {
    makerAmount: (isBuy ? factor * priceNumerator : factor * priceDenominator).toString(),
    takerAmount: (isBuy ? factor * priceDenominator : factor * priceNumerator).toString(),
  };
}

function losslessOpinionAmounts(
  isBuy: boolean,
  size: IntentDecimal,
  price: IntentDecimal,
): { makerAmount: string; takerAmount: string } {
  if (
    size.units === null ||
    price.units === null ||
    size.units <= 0n ||
    price.units <= 0n ||
    price.units >= INTENT_DECIMAL_SCALE
  ) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  const priceQuantum = INTENT_DECIMAL_SCALE / 1_000_000n;
  const priceNumerator = (price.units + priceQuantum / 2n) / priceQuantum;
  const priceDenominator = 1_000_000n;
  if (priceNumerator <= 0n || priceNumerator >= priceDenominator) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  const requestedMakerAmount = isBuy
    ? (size.units * price.units) / INTENT_DECIMAL_SCALE
    : size.units;
  const factor = isBuy
    ? requestedMakerAmount / priceNumerator
    : requestedMakerAmount / priceDenominator;
  if (factor === 0n) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  return {
    makerAmount: (isBuy ? factor * priceNumerator : factor * priceDenominator).toString(),
    takerAmount: (isBuy ? factor * priceDenominator : factor * priceNumerator).toString(),
  };
}

function opinionIntentAmounts(
  isBuy: boolean,
  size: IntentDecimal,
  price: IntentDecimal,
): { makerAmount: string; takerAmount: string } {
  if (size.numericValue !== null && price.numericValue !== null) {
    return roundedOpinionAmounts(isBuy, size.numericValue, price.numericValue);
  }
  return losslessOpinionAmounts(isBuy, size, price);
}

/** Bind every locally derivable artifact field to the caller's original plain-order intent. */
async function assertOpinionOrderIntent(
  parsed: ParsedOpinionServerOrder,
  params: OpinionDirectCreateOrderParams,
  marketMapping: OpinionMarketTokenMapping | OpinionMarketTokenMappingResolver | undefined,
): Promise<void> {
  // Direct signOpinionServerOrder callers get the same typed refusal as createOrder.
  if (Object.hasOwn(params, 'expiresAt')) throw expiresAtRefusal();
  if (params.intent !== undefined && params.intent !== 'order') {
    throw invalidServerOrder('does not match original order intent');
  }
  const owner = intentAddress(params.owner, 'owner');
  if (parsed.order.signer.toLowerCase() !== owner.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for owner/signer');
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
    const outcome = intentUint(params.outcome, 'outcome');
    if (
      (params.outcomeSide !== 'YES' && params.outcomeSide !== 'NO') ||
      String(parsed.marketId) !== outcome
    ) {
      throw invalidServerOrder('does not match original order intent for outcome/market id');
    }
    requestedOutcomeSide = params.outcomeSide;
  }

  const expectedSide = params.isBuy ? '0' : '1';
  if (typeof params.isBuy !== 'boolean' || parsed.order.side !== expectedSide) {
    throw invalidServerOrder('does not match original order intent for side');
  }
  const signatureType = params.signatureType ?? 0;
  if (signatureType !== 0 && signatureType !== 2) {
    throw invalidServerOrder('does not match original order intent for signature type');
  }
  if (parsed.order.signatureType !== String(signatureType)) {
    throw invalidServerOrder('does not match original order intent for signature type');
  }
  let expectedMaker = owner;
  if (signatureType === 2) {
    expectedMaker = intentAddress(params.safeAddress, 'safeAddress');
    if (expectedMaker.toLowerCase() === owner.toLowerCase()) {
      throw invalidServerOrder('does not match original order intent for Safe maker');
    }
  } else if (params.safeAddress !== undefined) {
    throw invalidServerOrder('does not match original order intent for EOA maker');
  }
  if (parsed.order.maker.toLowerCase() !== expectedMaker.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for maker');
  }

  const taker = intentAddress(params.taker ?? ZERO_ADDRESS, 'taker');
  if (parsed.order.taker.toLowerCase() !== taker.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for taker');
  }
  // Expiry is system-set (Opinion's 30-day default) and sits inside the signed struct, so the
  // caller sees it in the typed data and there is no caller intent to bind here.
  // Bind the requested order type and post-only intent. LIMIT is the default, matching the server.
  const requestedOrderType = params.orderType ?? 'LIMIT';
  if (requestedOrderType !== 'MARKET' && requestedOrderType !== 'LIMIT') {
    throw invalidServerOrder('does not match original order intent for orderType');
  }
  const expectedOrderType = requestedOrderType === 'MARKET' ? 1 : 2;
  if (parsed.orderType !== expectedOrderType) {
    throw invalidServerOrder('does not match original order intent for orderType');
  }
  const requestedPostOnly = params.postOnly === true;
  if (
    (requestedOrderType === 'MARKET' && requestedPostOnly) ||
    (parsed.postOnly === true) !== requestedPostOnly
  ) {
    throw invalidServerOrder('does not match original order intent for postOnly');
  }

  const size = intentDecimal(params.size, 'size');
  if (requestedOrderType === 'MARKET') {
    // MARKET price is ignored by the venue and carried as "0". The signed maker leg is the exact
    // sized amount: the quote spend on BUY, shares on SELL. Intent units are 1e18 and the pinned
    // Opinion collateral is 18dp, so they are the signed atoms.
    if (size.units === null || size.units <= 0n) {
      throw invalidServerOrder('does not match original order intent for size or amounts');
    }
    if (parsed.order.makerAmount !== size.units.toString()) {
      throw invalidServerOrder('does not match original order intent for size or amounts');
    }
  } else {
    const price = intentDecimal(params.price, 'price');
    const parsedPrice = parseIntentDecimal(parsed.price);
    const priceMatches =
      price.numericValue !== null
        ? Number(parsed.price) === price.numericValue
        : parsedPrice?.units !== null && parsedPrice?.units === price.units;
    if (!priceMatches) {
      throw invalidServerOrder('does not match original order intent for price');
    }
    const amounts = opinionIntentAmounts(params.isBuy, size, price);
    if (
      !respectsLimit(params.isBuy, price.units, parsed.order) ||
      parsed.order.makerAmount !== amounts.makerAmount ||
      parsed.order.takerAmount !== amounts.takerAmount
    ) {
      throw invalidServerOrder('does not match original order intent for price, size, or amounts');
    }
  }

  const mapping = await resolveOpinionMarketTokenMapping(marketMapping, parsed.marketId);
  if (params.asset !== undefined) {
    if (parsed.order.tokenId !== mapping.yesTokenId && parsed.order.tokenId !== mapping.noTokenId) {
      throw invalidServerOrder(
        'does not match original order intent for asset/market token mapping',
      );
    }
  } else {
    const expectedTokenId = requestedOutcomeSide === 'YES' ? mapping.yesTokenId : mapping.noTokenId;
    if (parsed.order.tokenId !== expectedTokenId) {
      throw invalidServerOrder('does not match original order intent for outcome/token id');
    }
  }
}

/** Sign only after reconstructing the complete artifact and binding it to caller intent. */
export async function signOpinionServerOrder(
  unsigned: unknown,
  signer: ClobTypedDataSigner,
  expectedIntent?: OpinionDirectCreateOrderParams,
  marketMapping?: OpinionMarketTokenMapping | OpinionMarketTokenMappingResolver,
): Promise<ClobOrderSignature> {
  const parsed = parseOpinionServerOrder(unsigned);
  if (expectedIntent) await assertOpinionOrderIntent(parsed, expectedIntent, marketMapping);
  const signature = await signer.signTypedData({
    domain: parsed.domain,
    types: OPINION_EIP712_TYPES,
    primaryType: OPINION_PRIMARY_TYPE,
    message: parsed.message,
  });
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) {
    throw invalidServerOrder('signer returned an invalid signature');
  }
  let recovered: string;
  try {
    recovered = verifyTypedData(
      parsed.domain,
      ETHERS_OPINION_ORDER_TYPES,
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

/** Build the exact opinion-clob-sdk 0.6.1 `POST /order` user-authenticated wire body. */
export function buildOpinionOrderPayload(
  unsigned: unknown,
  signature: string,
  timestamp: number,
): Record<string, unknown> {
  const parsed = parseOpinionServerOrder(unsigned);
  if (!SIGNATURE_RE.test(signature)) throw invalidServerOrder('has an invalid order signature');
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw invalidServerOrder('has an invalid wire timestamp');
  }
  const order = parsed.order;
  return {
    salt: order.salt,
    topicId: parsed.marketId,
    maker: order.maker,
    signer: order.signer,
    taker: order.taker,
    tokenId: order.tokenId,
    makerAmount: order.makerAmount,
    takerAmount: order.takerAmount,
    expiration: order.expiration,
    nonce: order.nonce,
    feeRateBps: order.feeRateBps,
    side: order.side,
    signatureType: order.signatureType,
    signature,
    sign: signature,
    contractAddress: '',
    currencyAddress: parsed.currencyAddress,
    // Preserve the venue SDK's market-order wire rule; hosted builds are limit-only today.
    price: opinionWirePrice(parsed.orderType, parsed.price),
    tradingMethod: parsed.orderType,
    timestamp,
    safeRate: '0',
    orderExpTime: order.expiration,
    postOnly: parsed.postOnly,
  };
}

function opinionWirePrice(orderType: number, price: string): string {
  return orderType === 1 ? '0' : price;
}

function opinionEnvelopeCode(body: OpinionEnvelope<unknown>): number | null {
  const { errno, code, errmsg, msg } = body;
  if (errno !== undefined && code !== undefined && errno !== code) return null;
  if (errmsg !== undefined && typeof errmsg !== 'string') return null;
  if (msg !== undefined && typeof msg !== 'string') return null;
  const value = errno === undefined ? code : errno;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

// A code alias alone, a server failure, or a reply carrying order data cannot rule out placement.
function isDefinitiveOpinionRefusal(body: Record<string, unknown> | null): boolean {
  if (!body || body.errno === undefined) return false;
  const errno = opinionEnvelopeCode(body);
  if (errno === null || errno === 0 || (errno >= 500 && errno <= 599)) return false;
  if (body.result == null) return true;
  const result = asRecord(body.result);
  return result !== null && Object.keys(result).length === 0;
}

function opinionEnvelopeDetail(body: OpinionEnvelope<unknown> | null, apiKey: string): string {
  if (!body) return '';
  // Display values never determine whether it is safe to resubmit an order.
  let code = '';
  for (const value of [body.errno, body.code]) {
    if (typeof value !== 'string' && !Number.isFinite(value)) continue;
    const text = String(value).trim();
    if (text && text !== '0') {
      code = text;
      break;
    }
  }
  const reason = [body.errmsg, body.msg].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  const detail = (code ? `(errno ${code})` : '') + (reason ? `: ${reason}` : '');
  if (!detail) return '';
  return (code ? ' ' : '') + venueTransportReason(detail, OPINION_OPENAPI_URL, { apikey: apiKey });
}

function opinionEnvelopeError(
  label: string,
  body: OpinionEnvelope<unknown> | null,
  apiKey: string,
): NetworkError {
  const detail = opinionEnvelopeDetail(body, apiKey);
  return invalidResponse(`Opinion ${label} response was unsuccessful${detail || ' or incomplete'}`);
}

function unwrapOpinionEnvelope<T>(raw: unknown, label: string, apiKey: string): T {
  const response = asRecord(raw) as OpinionEnvelope<T> | null;
  if (
    !response ||
    opinionEnvelopeCode(response) !== 0 ||
    (typeof response.errmsg === 'string' && response.errmsg.trim()) ||
    response.result === undefined ||
    !asRecord(response.result)
  ) {
    throw opinionEnvelopeError(label, response, apiKey);
  }
  return response.result;
}

/**
 * Opinion owner-order client. The hosted seam builds only; every credentialed request goes from
 * the caller process to Opinion's fixed OpenAPI origin and refuses redirects.
 */
export class OpinionAccountClient {
  private readonly fetchImpl: typeof fetch;
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: OpinionVenueCredentials;
  private readonly clock: () => number;
  private readonly buildOrder?: OpinionBuildOrder;
  private readonly reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  private readonly ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  /** Opinion market token assignments are immutable once published. */
  private readonly marketTokenMappings = new Map<number, OpinionMarketTokenMapping>();
  private readonly maxMarketTokenMappings: number;

  constructor(
    opts: {
      credentials?: OpinionVenueCredentials;
      fetchImpl?: typeof fetch;
      clock?: () => number;
      buildOrder?: OpinionBuildOrder;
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
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.volume = new VenueVolumeSink('opinion', opts);
    this.#credentials = opts.credentials;
    this.clock = opts.clock ?? Date.now;
    this.buildOrder = opts.buildOrder;
    this.reserveOrder = opts.reserveOrder;
    this.ackOrder = opts.ackOrder;
  }

  /** Whether this SDK instance has a user API key for direct owner requests. */
  isConfigured(): boolean {
    return Boolean(this.#credentials?.apiKey);
  }

  /** Build at Predictefy, verify and sign locally, then submit directly under the user's API key. */
  async createOrder(
    params: OpinionDirectCreateOrderParams,
    signer: ClobTypedDataSigner,
  ): Promise<OpinionDirectOrderSubmission> {
    if (!this.buildOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_BASE_URL_REQUIRED',
        message:
          'Opinion venue-direct createOrder requires a configured Predictefy execution build client',
        retryable: false,
        exchange: 'opinion',
      });
    }
    const reserveOrder = this.reserveOrder;
    if (!reserveOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_RESERVATION_CLIENT_REQUIRED',
        message:
          'Opinion venue-direct createOrder requires a configured Predictefy execution reservation client',
        retryable: false,
        exchange: 'opinion',
      });
    }
    const built = await this.buildOrder(opinionHostedBuildRequest(params));
    if (built.venue !== 'opinion' || built.intent !== 'order') {
      throw invalidServerOrder('build response has the wrong venue or intent');
    }
    const signed = await signOpinionServerOrder(built.unsigned, signer, params, (marketId) =>
      this.marketTokenMapping(marketId),
    );
    const apiKey = this.configuredApiKey('submit');
    const payload = buildOpinionOrderPayload(
      built.unsigned,
      signed.signature,
      Math.floor(this.clock() / 1_000),
    );
    // The signed salt is fixed before the write and survives an unknown venue outcome.
    const sentClientOrderId = String(payload.salt ?? '');
    // Reserve after signing so the 120 s token is not spent on the signer.
    const reservation = await reserveOrder({
      venue: 'opinion',
      executionId: built.executionId,
    });
    let raw: unknown;
    try {
      raw = await this.venueJson('POST', OPINION_ORDER_PATH, apiKey, payload);
    } catch (error) {
      throw outcomeUnknown(error, built.executionId, sentClientOrderId) ?? error;
    }
    const response = asRecord(raw);
    if (isDefinitiveOpinionRefusal(response)) {
      throw opinionEnvelopeError('order-create', response, apiKey);
    }
    let order: AccountOpenOrderRow;
    try {
      const result = unwrapOpinionEnvelope<OpinionOrderDetail>(raw, 'order-create', apiKey);
      if (!result.orderData) {
        throw invalidResponse('Opinion order-create response omitted orderData');
      }
      const normalized = normalizeOpinionOrder(result.orderData);
      if (!normalized) {
        throw invalidResponse('Opinion order-create response omitted required order fields');
      }
      order = normalized;
    } catch (error) {
      throw outcomeUnknown(error, built.executionId, sentClientOrderId) ?? error;
    }
    // 2026-12-02: one placed observation as soon as the venue accepts, before the hosted ack,
    // so an ack failure never hides it; never changes this result.
    const market = params.orderType === 'MARKET';
    const asset = params.asset ?? params.outcome;
    this.volume.placed({
      instrumentId: asset === undefined || asset === null ? null : String(asset).trim() || null,
      outcomeId: params.outcomeSide ?? null,
      orderId: order.orderId,
      // Market buys size by quote amount. Market sells and limit orders size in shares.
      quantity: market && params.isBuy ? null : sdkVolumeAmount(params.size, 'share'),
      limitPrice: market ? null : sdkVolumeAmount(params.price, 'probability'),
      side: params.isBuy ? 'buy' : 'sell',
      orderType: market ? 'market' : 'limit',
    });
    const acknowledgement = await this.acknowledge({
      venue: 'opinion',
      executionId: built.executionId,
      venueRef: order.orderId,
      owner: params.owner,
      reservationToken: reservation.reservationToken,
    });
    return {
      executionId: built.executionId,
      orderId: order.orderId,
      status: order.status,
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

  /** Fetch every pending owner order, optionally restricted to one market. */
  fetchOpenOrders(marketId?: string | number): Promise<AccountOpenOrderRow[]> {
    return this.fetchOrders(OPINION_OPEN_STATUS, marketId);
  }

  /** Fetch every filled, canceled, expired, or failed owner order. */
  fetchClosedOrders(): Promise<AccountOpenOrderRow[]> {
    return this.fetchOrders(OPINION_CLOSED_STATUSES);
  }

  /** Fetch every owner order across all five documented statuses. */
  fetchAllOrders(): Promise<AccountOpenOrderRow[]> {
    return this.fetchOrders(OPINION_ALL_STATUSES);
  }

  /** Fetch one order directly under an explicit caller API-key context. */
  async fetchOrder(orderId: string, account: OpinionAccountAuth): Promise<AccountOpenOrderRow> {
    const id = this.requireOrderId(orderId);
    const apiKey = this.accountApiKey(account, 'read order status');
    const raw = await this.venueJson(
      'GET',
      `${OPINION_ORDER_PATH}/${encodeURIComponent(id)}`,
      apiKey,
    );
    const result = unwrapOpinionEnvelope<OpinionOrderDetail>(raw, 'order-detail', apiKey);
    if (!result.orderData) throw invalidResponse('Opinion order detail omitted orderData');
    const normalized = normalizeOpinionOrder(result.orderData);
    if (!normalized || normalized.orderId !== id) {
      throw invalidResponse('Opinion order detail omitted or mismatched required order fields');
    }
    return normalized;
  }

  /** Cancel one order directly under an explicit caller API-key context. */
  async cancelOrder(
    orderId: string,
    account: OpinionAccountAuth,
  ): Promise<OpinionDirectCancelResult> {
    const id = this.requireOrderId(orderId);
    const apiKey = this.accountApiKey(account, 'cancel an order');
    const raw = await this.venueJson('POST', OPINION_CANCEL_PATH, apiKey, { orderId: id });
    const result = unwrapOpinionEnvelope<OpinionCancelDetail>(raw, 'order-cancel', apiKey);
    if (typeof result.result !== 'boolean') {
      throw invalidResponse('Opinion order-cancel response omitted its result boolean');
    }
    // 2026-12-02: report the observed state only when the venue confirms the cancel.
    if (result.result) {
      this.volume.state({
        orderId: id,
        orderState: 'cancelled',
        instrumentId: null,
        outcomeId: null,
      });
    }
    return { orderId: id, canceled: result.result, raw };
  }

  async fetchPositions(): Promise<never> {
    throw unsupported('positions');
  }

  async fetchMyTrades(): Promise<never> {
    throw unsupported('trades');
  }

  async fetchBalance(): Promise<never> {
    throw unsupported('balances');
  }

  private async fetchOrders(
    status?: string,
    marketId?: string | number,
  ): Promise<AccountOpenOrderRow[]> {
    const apiKey = this.configuredApiKey('read owner orders');
    const rows: AccountOpenOrderRow[] = [];
    for (let page = 1; page <= OPINION_ORDER_MAX_PAGES; page++) {
      const result = await this.get<OpinionOrderList>(
        OPINION_ORDER_PATH,
        {
          page,
          limit: OPINION_ORDER_PAGE_SIZE,
          marketId,
          chainId: this.#credentials?.chainId ?? OPINION_CHAIN_ID,
          status,
        },
        apiKey,
      );
      const { total, list } = result;
      if (total === 0 && list === null) return rows;
      if (
        !Array.isArray(list) ||
        typeof total !== 'number' ||
        !Number.isSafeInteger(total) ||
        total < 0
      ) {
        throw invalidResponse('Opinion order list omitted required total or list fields');
      }
      rows.push(...normalizeOpinionOrders(list));
      if (list.length < OPINION_ORDER_PAGE_SIZE || rows.length >= total) return rows;
    }
    throw invalidResponse(
      `Opinion order list exceeded the ${OPINION_ORDER_MAX_PAGES}-page safety bound`,
    );
  }

  private async get<T>(
    path: string,
    params: Record<string, unknown> | undefined,
    apiKey: string,
  ): Promise<T> {
    const query = buildQuery(params);
    const raw = await this.venueJson('GET', `${path}${query ? `?${query}` : ''}`, apiKey);
    return unwrapOpinionEnvelope<T>(raw, 'owner-order', apiKey);
  }

  private async marketTokenMapping(marketId: number): Promise<OpinionMarketTokenMapping> {
    const cached = this.marketTokenMappings.get(marketId);
    if (cached) {
      // Re-insert so the Map's insertion order tracks recency (true LRU).
      this.marketTokenMappings.delete(marketId);
      this.marketTokenMappings.set(marketId, cached);
      return cached;
    }
    const apiKey = this.configuredApiKey('verify an order market');
    const raw = await this.venueJson(
      'GET',
      `${OPINION_MARKET_PATH}/${encodeURIComponent(String(marketId))}`,
      apiKey,
    );
    const result = unwrapOpinionEnvelope<{ data?: unknown }>(raw, 'market-detail', apiKey);
    const mapping = parseOpinionMarketTokenMapping(result.data);
    if (!mapping) {
      throw invalidResponse('Opinion market-detail response omitted valid market token data');
    }
    if (mapping.marketId !== marketId) {
      throw invalidResponse('Opinion market-detail response returned a mismatched marketId');
    }
    this.rememberMarketTokenMapping(marketId, mapping);
    return mapping;
  }

  /** Insert as most recent and evict the least recently used entry first when at the cap. */
  private rememberMarketTokenMapping(marketId: number, mapping: OpinionMarketTokenMapping): void {
    this.marketTokenMappings.delete(marketId);
    if (this.marketTokenMappings.size >= this.maxMarketTokenMappings) {
      const oldest = this.marketTokenMappings.keys().next();
      if (!oldest.done) this.marketTokenMappings.delete(oldest.value);
    }
    this.marketTokenMappings.set(marketId, mapping);
  }

  private configuredApiKey(verb: string): string {
    if (this.#credentials?.apiKey) return this.#credentials.apiKey;
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: `opinion apiKey is required to ${verb}`,
      retryable: false,
      exchange: 'opinion',
    });
  }

  private accountApiKey(account: OpinionAccountAuth, verb: string): string {
    if (
      account &&
      typeof account === 'object' &&
      typeof account.apiKey === 'string' &&
      account.apiKey
    ) {
      return account.apiKey;
    }
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: `opinion authenticated requests require an explicit caller apiKey to ${verb}`,
      retryable: false,
      exchange: 'opinion',
    });
  }

  private requireOrderId(orderId: string): string {
    const id = typeof orderId === 'string' ? orderId.trim() : '';
    if (id) return id;
    throw new ValidationError({
      status: 0,
      code: 'VALIDATION_ERROR',
      message: 'Opinion orderId is required',
      retryable: false,
      exchange: 'opinion',
    });
  }

  private async venueJson(
    method: 'GET' | 'POST',
    path: string,
    apiKey: string,
    payload?: unknown,
  ): Promise<unknown> {
    let response: Response;
    try {
      // Redirects are refused so a caller credential can never cross the fixed venue host.
      response = await this.fetchImpl(`${OPINION_OPENAPI_URL}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
          apikey: apiKey,
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        redirect: 'error',
      });
    } catch (error) {
      throw openApiNetworkError(error);
    }

    let raw: unknown;
    try {
      const text = await response.text();
      raw = text ? JSON.parse(text) : null;
    } catch {
      const error = invalidResponse('Opinion OpenAPI returned unreadable JSON');
      if (response.status >= 400 && response.status < 500) definitiveOutcomeErrors.add(error);
      throw error;
    }
    if (response.ok) return raw;

    const body = asRecord(raw);
    const detail = opinionEnvelopeDetail(body, apiKey);
    const message = `Opinion OpenAPI request failed with HTTP ${response.status}${detail}`;
    // A client error must not turn an ambiguous order envelope into a definitive refusal.
    if (
      method === 'POST' &&
      path === OPINION_ORDER_PATH &&
      response.status < 500 &&
      body &&
      !isDefinitiveOpinionRefusal(body)
    ) {
      throw invalidResponse(message);
    }
    throw new NetworkError({
      status: response.status,
      code: 'VENUE_HTTP_ERROR',
      message,
      retryable: response.status === 429 || response.status >= 500,
      exchange: 'opinion',
    });
  }
}

// --- Wave 3 Direct zero-hop adapter ---

const OPINION_DIRECT_ORIGIN = new URL(OPINION_OPENAPI_URL).origin;
const OPINION_DIRECT_BASE_PATH = new URL(OPINION_OPENAPI_URL).pathname;
const OPINION_DIRECT_ORDER_PATH = `${OPINION_DIRECT_BASE_PATH}${OPINION_ORDER_PATH}`;
const OPINION_DIRECT_CANCEL_PATH = `${OPINION_DIRECT_BASE_PATH}${OPINION_CANCEL_PATH}`;
const OPINION_API_KEY_RE = /^[!-~]{1,256}$/;
const PRIVATE_KEY_HEX_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const DIRECT_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const MAX_DECIMAL_STR_LEN = 64;
const DIRECT_RECONCILE_TOLERANCE_UNITS = 1_000_000_000_000n; // 1e-6 at 1e18 scale

const OPINION_STATUS_CODE_TO_BUCKET: Readonly<
  Record<number, 'open' | 'filled' | 'canceled' | 'expired' | 'rejected'>
> = {
  1: 'open',
  2: 'filled',
  3: 'canceled',
  4: 'expired',
  5: 'rejected',
};
const OPINION_STATUS_OPEN = new Set(['pending', 'open', 'new', 'active', 'accepted', 'live']);
const OPINION_STATUS_PARTIAL = new Set([
  'partially_filled',
  'partially-filled',
  'partiallyfilled',
  'partially filled',
  'partial',
]);
const OPINION_STATUS_FILLED = new Set(['finished', 'filled', 'matched']);
const OPINION_STATUS_CANCELED = new Set(['canceled', 'cancelled']);
const OPINION_STATUS_EXPIRED = new Set(['expired']);
const OPINION_STATUS_REJECTED = new Set(['rejected', 'failed', 'invalid']);

export interface OpinionCtfDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}

export interface OpinionCtfOrderInput {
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

export interface OpinionCtfSignOutput {
  digest: string;
  signature: string;
  signer: string;
}

export interface OpinionCtfNativeSigner {
  readonly closed?: boolean;
  readonly address?: string;
  signOrder(domain: OpinionCtfDomain, order: OpinionCtfOrderInput): OpinionCtfSignOutput;
  close(): void;
}

interface OpinionNativeAddonSurface {
  ABI_VERSION: number;
  RECORD_LEN: number;
  CtfOrderSigner?: new (secretKey: Uint8Array) => OpinionCtfNativeSigner;
}

export interface OpinionDirectAdapterOptions {
  apiKey: string;
  privateKeyHex: string;
  /** Controlling EOA address; derived from privateKeyHex when omitted, verified when supplied. */
  address?: string;
  /** Funds-holding Safe maker for signatureType 2; must differ from the signer address. */
  safeAddress?: string;
  signatureType?: 0 | 2;
  /** Exchange domain address; must belong to OPINION_KNOWN_EXCHANGES. */
  exchangeAddress?: string;
  /** Defaults to https://openapi.opinion.trade (origin of OPINION_OPENAPI_URL). */
  origin?: string;
  /** Optional taker restriction; defaults to ZERO_ADDRESS. */
  taker?: string;
  /** Order expiration in unix seconds (non-negative safe integer, default 0). */
  expirationSeconds?: number;
  /** Optional wall-clock source in milliseconds; defaults to Date.now. */
  nowMs?: () => number;
  /**
   * Native signer injection:
   * - instance: borrowed for the lifetime of the adapter (not closed on adapter.close()).
   * - false: force ethers SigningKey fallback even when @predictefy/exec-core-node is installed.
   * - undefined: auto-discover ABI-validated CtfOrderSigner, falling back to ethers when absent.
   */
  nativeSigner?: OpinionCtfNativeSigner | false;
  /** Default postOnly flag for signed limit orders (default false). */
  postOnly?: boolean;
}

interface ScaledNonNeg {
  units: bigint;
  scale: number;
}

function isOpinionDirectId(value: unknown): value is string {
  return validId(value) && value !== '.' && value !== '..' && !/\p{Cs}/u.test(value);
}

function directOpinionOrigin(raw = OPINION_DIRECT_ORIGIN): string {
  directCheck(typeof raw === 'string');
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  directCheck(url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
  directCheck(raw === url.origin || raw === url.origin + '/');
  return url.origin;
}

function parseNonNegDecimalStr(raw: unknown): ScaledNonNeg {
  directCheck(
    typeof raw === 'string' && raw.length <= MAX_DECIMAL_STR_LEN && DIRECT_DECIMAL_RE.test(raw),
  );
  const dot = raw.indexOf('.');
  const scale = dot < 0 ? 0 : raw.length - dot - 1;
  const units = BigInt(dot < 0 ? raw : raw.slice(0, dot) + raw.slice(dot + 1));
  return { units, scale };
}

function compareScaledNonNeg(a: ScaledNonNeg, b: ScaledNonNeg): number {
  const scale = Math.max(a.scale, b.scale);
  const au = a.units * 10n ** BigInt(scale - a.scale);
  const bu = b.units * 10n ** BigInt(scale - b.scale);
  return au < bu ? -1 : au > bu ? 1 : 0;
}

function addScaledNonNeg(a: ScaledNonNeg, b: ScaledNonNeg): ScaledNonNeg {
  const scale = Math.max(a.scale, b.scale);
  return {
    units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale),
    scale,
  };
}

function mulScaledNonNeg(a: ScaledNonNeg, b: ScaledNonNeg): ScaledNonNeg {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

function isDecimalMultipleStr(value: string, step: string): boolean {
  const v = parseNonNegDecimalStr(value);
  const s = parseNonNegDecimalStr(step);
  directCheck(s.units > 0n);
  const scale = Math.max(v.scale, s.scale);
  return (
    (v.units * 10n ** BigInt(scale - v.scale)) % (s.units * 10n ** BigInt(scale - s.scale)) === 0n
  );
}

function opinionDirectPlainDecimal(value: number): string {
  directCheck(typeof value === 'number' && Number.isFinite(value) && value > 0);
  const text = plainDecimal(value);
  directCheck(text.length <= MAX_DECIMAL_STR_LEN && DIRECT_DECIMAL_RE.test(text));
  return text;
}

function scaledCloseWithinTolerance(a: ScaledNonNeg, b: ScaledNonNeg): boolean {
  const scale = Math.max(a.scale, b.scale, 18);
  const au = a.units * 10n ** BigInt(scale - a.scale);
  const bu = b.units * 10n ** BigInt(scale - b.scale);
  const diff = au >= bu ? au - bu : bu - au;
  const tol = DIRECT_RECONCILE_TOLERANCE_UNITS * 10n ** BigInt(scale - 18);
  return diff <= tol;
}

function scaledToSafePositiveNumber(val: ScaledNonNeg): number {
  const scalePow = 10n ** BigInt(val.scale);
  const raw =
    val.scale === 0
      ? val.units.toString()
      : `${(val.units / scalePow).toString()}.${(val.units % scalePow).toString().padStart(val.scale, '0')}`;
  const num = Number(raw);
  directCheck(Number.isFinite(num) && num > 0 && num <= Number.MAX_SAFE_INTEGER);
  return num;
}

function scaledRatioToPrice(numerator: ScaledNonNeg, denominator: ScaledNonNeg): number {
  directCheck(numerator.units > 0n && denominator.units > 0n);
  const precision = 12;
  const scale = Math.max(numerator.scale, denominator.scale);
  const num = numerator.units * 10n ** BigInt(scale - numerator.scale + precision);
  const den = denominator.units * 10n ** BigInt(scale - denominator.scale);
  const scaled = (num + den / 2n) / den;
  const value = Number(scaled) / 10 ** precision;
  directCheck(Number.isFinite(value) && value > 0 && value < 1);
  return value;
}

function parsePositiveMarketId(value: unknown): number {
  if (typeof value === 'number') {
    directCheck(Number.isSafeInteger(value) && value > 0);
    return value;
  }
  if (typeof value === 'string' && POSITIVE_INT_RE.test(value)) {
    const parsed = Number(value);
    directCheck(Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === value);
    return parsed;
  }
  throw Error('Invalid venue data');
}

function writePrivateKeyHex(hex: string, target: Uint8Array): void {
  directCheck(typeof hex === 'string' && PRIVATE_KEY_HEX_RE.test(hex));
  const raw = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  for (let i = 0; i < 32; i++) {
    target[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  }
}

function assertCanonicalLowSSignature(signature: string): void {
  directCheck(typeof signature === 'string' && SIGNATURE_RE.test(signature));
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  directCheck(s > 0n && s <= SECP256K1_HALF_N && (v === 27 || v === 28));
}

function parseOpinionStatusBucket(
  data: Record<string, unknown>,
): 'open' | 'partial' | 'filled' | 'canceled' | 'expired' | 'rejected' {
  const hasCode = data.status !== undefined;
  const hasEnum = data.statusEnum !== undefined;
  directCheck(hasCode || hasEnum);

  let codeBucket: 'open' | 'filled' | 'canceled' | 'expired' | 'rejected' | undefined;
  if (hasCode) {
    directCheck(typeof data.status === 'number' && Number.isSafeInteger(data.status));
    codeBucket = OPINION_STATUS_CODE_TO_BUCKET[data.status];
    directCheck(codeBucket !== undefined);
  }

  let enumBucket: 'open' | 'partial' | 'filled' | 'canceled' | 'expired' | 'rejected' | undefined;
  if (hasEnum) {
    directCheck(typeof data.statusEnum === 'string' && data.statusEnum.trim().length > 0);
    const label = data.statusEnum.trim().toLowerCase();
    if (OPINION_STATUS_OPEN.has(label)) enumBucket = 'open';
    else if (OPINION_STATUS_PARTIAL.has(label)) enumBucket = 'partial';
    else if (OPINION_STATUS_FILLED.has(label)) enumBucket = 'filled';
    else if (OPINION_STATUS_CANCELED.has(label)) enumBucket = 'canceled';
    else if (OPINION_STATUS_EXPIRED.has(label)) enumBucket = 'expired';
    else if (OPINION_STATUS_REJECTED.has(label)) enumBucket = 'rejected';
    else throw Error('Invalid venue response');
  }

  if (codeBucket !== undefined && enumBucket !== undefined) {
    if (codeBucket === 'open' && enumBucket === 'partial') {
      return 'partial';
    }
    directCheck(codeBucket === enumBucket);
  }
  return enumBucket ?? codeBucket!;
}

function parseOpinionSide(data: Record<string, unknown>): 'buy' | 'sell' | undefined {
  const hasCode = data.side !== undefined;
  const hasEnum = data.sideEnum !== undefined;
  if (!hasCode && !hasEnum) return undefined;

  let codeSide: 'buy' | 'sell' | undefined;
  if (hasCode) {
    directCheck(data.side === 1 || data.side === 2);
    codeSide = data.side === 1 ? 'buy' : 'sell';
  }

  let enumSide: 'buy' | 'sell' | undefined;
  if (hasEnum) {
    directCheck(typeof data.sideEnum === 'string');
    const label = data.sideEnum.trim().toLowerCase();
    directCheck(label === 'buy' || label === 'sell');
    enumSide = label;
  }

  if (codeSide !== undefined && enumSide !== undefined) {
    directCheck(codeSide === enumSide);
  }
  return enumSide ?? codeSide;
}

function parseOpinionOutcomeSide(data: Record<string, unknown>): 'yes' | 'no' | undefined {
  const hasCode = data.outcomeSide !== undefined;
  const hasEnum = data.outcomeSideEnum !== undefined;
  const hasOutcome = data.outcome !== undefined;
  if (!hasCode && !hasEnum && !hasOutcome) return undefined;

  let codeOutcome: 'yes' | 'no' | undefined;
  if (hasCode) {
    directCheck(data.outcomeSide === 1 || data.outcomeSide === 2);
    codeOutcome = data.outcomeSide === 1 ? 'yes' : 'no';
  }

  let enumOutcome: 'yes' | 'no' | undefined;
  if (hasEnum) {
    directCheck(typeof data.outcomeSideEnum === 'string');
    const label = data.outcomeSideEnum.trim().toLowerCase();
    directCheck(label === 'yes' || label === 'no');
    enumOutcome = label;
  }

  let outcomeLabel: 'yes' | 'no' | undefined;
  if (hasOutcome) {
    directCheck(typeof data.outcome === 'string' && data.outcome.trim().length > 0);
    const label = data.outcome.trim().toLowerCase();
    if (label === 'yes' || label === 'no') {
      outcomeLabel = label;
    }
  }

  if (codeOutcome !== undefined && enumOutcome !== undefined) {
    directCheck(codeOutcome === enumOutcome);
  }
  const resolved = enumOutcome ?? codeOutcome;
  if (resolved !== undefined && outcomeLabel !== undefined) {
    directCheck(resolved === outcomeLabel);
  }
  return resolved ?? outcomeLabel;
}

function validateOpinionTradingMethod(data: Record<string, unknown>): void {
  if (data.tradingMethod !== undefined) {
    directCheck(data.tradingMethod === 2);
  }
  if (data.tradingMethodEnum !== undefined) {
    directCheck(
      typeof data.tradingMethodEnum === 'string' &&
        data.tradingMethodEnum.trim().toLowerCase() === 'limit',
    );
  }
}

function validateOpinionEnvelopeCodes(body: Record<string, unknown>): number {
  const code = opinionEnvelopeCode(body);
  directCheck(code !== null);
  return code;
}

function parseOpinionTrades(
  rawTrades: unknown,
  venueOrderId: string,
  side: 'buy' | 'sell',
  limitPrice: ScaledNonNeg,
  filledShares: ScaledNonNeg,
  filledAmount: ScaledNonNeg | undefined,
): Fill[] {
  directCheck(Array.isArray(rawTrades));
  const len = rawTrades.length;
  directCheck(len > 0);
  const fills: Fill[] = [];
  const seenFillIds = new Set<string>();
  let totalShares: ScaledNonNeg = { units: 0n, scale: 0 };
  let totalNotional: ScaledNonNeg = { units: 0n, scale: 0 };
  const oneScaled: ScaledNonNeg = { units: 1n, scale: 0 };
  const zeroScaled: ScaledNonNeg = { units: 0n, scale: 0 };

  for (let i = 0; i < len; i++) {
    // Reject sparse arrays explicitly.
    directCheck(Object.hasOwn(rawTrades, i));
    const entry = asRecord(rawTrades[i]);
    directCheck(entry !== null);

    const shares = parseNonNegDecimalStr(entry.shares);
    directCheck(shares.units > 0n);

    const hasPrice = entry.price !== undefined;
    const hasAmount = entry.amount !== undefined;
    directCheck(hasPrice || hasAmount);

    let tradePriceNum: number;
    let tradeNotional: ScaledNonNeg;
    if (hasPrice && hasAmount) {
      const price = parseNonNegDecimalStr(entry.price);
      const amount = parseNonNegDecimalStr(entry.amount);
      directCheck(price.units > 0n && compareScaledNonNeg(price, oneScaled) < 0);
      directCheck(amount.units > 0n);
      const expectedAmount = mulScaledNonNeg(shares, price);
      directCheck(scaledCloseWithinTolerance(amount, expectedAmount));
      const cmpLimit = compareScaledNonNeg(price, limitPrice);
      directCheck(side === 'buy' ? cmpLimit <= 0 : cmpLimit >= 0);
      tradePriceNum = scaledToSafePositiveNumber(price);
      tradeNotional = amount;
    } else if (hasPrice) {
      const price = parseNonNegDecimalStr(entry.price);
      directCheck(price.units > 0n && compareScaledNonNeg(price, oneScaled) < 0);
      const cmpLimit = compareScaledNonNeg(price, limitPrice);
      directCheck(side === 'buy' ? cmpLimit <= 0 : cmpLimit >= 0);
      tradePriceNum = scaledToSafePositiveNumber(price);
      tradeNotional = mulScaledNonNeg(shares, price);
    } else {
      const amount = parseNonNegDecimalStr(entry.amount);
      directCheck(amount.units > 0n);
      const limitNotional = mulScaledNonNeg(shares, limitPrice);
      const cmpLimit = compareScaledNonNeg(amount, limitNotional);
      directCheck(side === 'buy' ? cmpLimit <= 0 : cmpLimit >= 0);
      tradePriceNum = scaledRatioToPrice(amount, shares);
      tradeNotional = amount;
    }
    directCheck(tradePriceNum > 0 && tradePriceNum < 1);

    const rawId = entry.tradeNo ?? entry.txHash ?? entry.id;
    let fillId: string;
    if (rawId !== undefined) {
      directCheck(isOpinionDirectId(rawId));
      fillId = rawId;
    } else {
      fillId = `${venueOrderId}:${i}`;
    }
    directCheck(!seenFillIds.has(fillId));
    seenFillIds.add(fillId);

    totalShares = addScaledNonNeg(totalShares, shares);
    totalNotional = addScaledNonNeg(totalNotional, tradeNotional);
    fills.push({ fillId, size: scaledToSafePositiveNumber(shares), price: tradePriceNum });
  }

  directCheck(compareScaledNonNeg(totalShares, zeroScaled) > 0);
  directCheck(compareScaledNonNeg(totalShares, filledShares) === 0);
  if (filledAmount !== undefined) {
    // Positive filled shares require strictly positive reported notional before tolerance checks.
    directCheck(filledAmount.units > 0n);
    directCheck(scaledCloseWithinTolerance(totalNotional, filledAmount));
  }
  const weightedLimit = mulScaledNonNeg(totalShares, limitPrice);
  const cmpWeighted = compareScaledNonNeg(totalNotional, weightedLimit);
  directCheck(side === 'buy' ? cmpWeighted <= 0 : cmpWeighted >= 0);
  scaledRatioToPrice(totalNotional, totalShares);
  return fills;
}

/** The venue can echo a price with noise after 6 decimals, such as 0.60000002400000096 for 0.6. */
function isSignedOpinionPrice(echoed: ScaledNonNeg, signed: ScaledNonNeg): boolean {
  const scale = Math.max(echoed.scale, signed.scale);
  const diff =
    echoed.units * 10n ** BigInt(scale - echoed.scale) -
    signed.units * 10n ** BigInt(scale - signed.scale);
  return (diff < 0n ? -diff : diff) * 2_000_000n < 10n ** BigInt(scale);
}

/**
 * Read the venue's own place-order reply. It names the order in `transNo`, which is the id that the
 * cancel endpoint takes. `filled` ("0/10") does not say if it counts shares or money, so no fill is read.
 */
function parsePlacedOpinionOrder(
  data: Record<string, unknown>,
  venueOrderId: unknown,
  bucket: ReturnType<typeof parseOpinionStatusBucket>,
): OrderResult {
  directCheck(data.error === undefined && isOpinionDirectId(venueOrderId));
  if (bucket === 'open' || bucket === 'partial' || bucket === 'filled') {
    return { accepted: true, venueOrderId };
  }
  // An order that has ended releases the spend only when nothing was filled.
  directCheck(
    typeof data.filled === 'string' &&
      parseNonNegDecimalStr(data.filled.split('/', 1)[0]).units === 0n,
  );
  return bucket === 'rejected' ? { accepted: false } : { accepted: false, venueOrderId };
}

function parseDirectOpinionOrderReceipt(
  body: Record<string, unknown>,
  refused: boolean,
  order?: Readonly<DirectOrder>,
): OrderResult {
  const envelopeCode = validateOpinionEnvelopeCodes(body);
  if (envelopeCode !== 0) {
    directCheck(isDefinitiveOpinionRefusal(body));
    return { accepted: false };
  }
  directCheck(!refused);
  directCheck(body.error === undefined);
  directCheck(body.errmsg === undefined || body.errmsg === '');
  directCheck(body.msg === undefined || body.msg === '');

  const result = asRecord(body.result);
  directCheck(result !== null);
  // The venue documents both spellings of these names.
  const data = asRecord(result.orderData ?? result.order_data);
  directCheck(data !== null);
  const transNo = data.transNo ?? data.trans_no;
  const marketId = data.marketId ?? data.topicId ?? data.topic_id;

  let expectedMarketId: number | undefined;
  let expectedPrice: ScaledNonNeg | undefined;
  let expectedSize: ScaledNonNeg | undefined;
  let expectedTokenId: string | null = null;
  let expectedOutcomeSide: 'yes' | 'no' | undefined;
  if (order !== undefined) {
    directCheck(
      asRecord(order) !== null &&
        isOpinionDirectId(order.id) &&
        isOpinionDirectId(order.marketId) &&
        isOpinionDirectId(order.outcomeId) &&
        (order.side === 'buy' || order.side === 'sell'),
    );
    expectedMarketId = parsePositiveMarketId(order.marketId);
    expectedPrice = parseNonNegDecimalStr(opinionDirectPlainDecimal(order.price));
    expectedSize = parseNonNegDecimalStr(opinionDirectPlainDecimal(order.size));
    directCheck(
      expectedPrice.units > 0n &&
        compareScaledNonNeg(expectedPrice, { units: 1n, scale: 0 }) < 0 &&
        expectedSize.units > 0n,
    );
    expectedTokenId = positiveTokenId(order.outcomeId);
    const normalizedOutcome = order.outcomeId.toLowerCase();
    if (normalizedOutcome === 'yes' || normalizedOutcome === 'no') {
      expectedOutcomeSide = normalizedOutcome;
    }
  }

  const bucket = parseOpinionStatusBucket(data);
  const zeroScaled: ScaledNonNeg = { units: 0n, scale: 0 };
  const oneScaled: ScaledNonNeg = { units: 1n, scale: 0 };

  validateOpinionTradingMethod(data);
  const echoedOutcomeSide = parseOpinionOutcomeSide(data);
  if (echoedOutcomeSide !== undefined && expectedOutcomeSide !== undefined) {
    directCheck(echoedOutcomeSide === expectedOutcomeSide);
  }

  if (data.tokenId !== undefined) {
    const tokenId = positiveTokenId(data.tokenId);
    directCheck(tokenId !== null);
    if (expectedTokenId !== null) directCheck(tokenId === expectedTokenId);
  }

  const echoedMarketId = marketId !== undefined ? parsePositiveMarketId(marketId) : undefined;
  if (echoedMarketId !== undefined && expectedMarketId !== undefined) {
    directCheck(echoedMarketId === expectedMarketId);
  }
  const echoedSide = parseOpinionSide(data);
  if (echoedSide !== undefined && order !== undefined) {
    directCheck(echoedSide === order.side);
  }
  const echoedPrice = data.price !== undefined ? parseNonNegDecimalStr(data.price) : undefined;
  if (echoedPrice !== undefined) {
    directCheck(echoedPrice.units > 0n && compareScaledNonNeg(echoedPrice, oneScaled) < 0);
    if (expectedPrice !== undefined) {
      directCheck(isSignedOpinionPrice(echoedPrice, expectedPrice));
    }
  }
  if (transNo !== undefined && data.filledShares === undefined) {
    directCheck(echoedSide !== undefined);
    return parsePlacedOpinionOrder(data, transNo, bucket);
  }
  const echoedOrderShares =
    data.orderShares !== undefined ? parseNonNegDecimalStr(data.orderShares) : undefined;
  if (echoedOrderShares !== undefined) {
    directCheck(echoedOrderShares.units > 0n);
    if (expectedSize !== undefined) {
      directCheck(compareScaledNonNeg(echoedOrderShares, expectedSize) === 0);
    }
  }
  const echoedFilledShares =
    data.filledShares !== undefined ? parseNonNegDecimalStr(data.filledShares) : undefined;
  const echoedFilledAmount =
    data.filledAmount !== undefined ? parseNonNegDecimalStr(data.filledAmount) : undefined;

  const rawOrderId = transNo ?? data.orderId;
  if (bucket === 'rejected') {
    // Only a definitive rejection with no live orderId and zero fill evidence releases spend.
    directCheck(rawOrderId == null || rawOrderId === '');
    if (echoedFilledShares !== undefined) {
      directCheck(compareScaledNonNeg(echoedFilledShares, zeroScaled) === 0);
    }
    if (echoedFilledAmount !== undefined) {
      directCheck(compareScaledNonNeg(echoedFilledAmount, zeroScaled) === 0);
    }
    if (data.trades !== undefined) {
      directCheck(Array.isArray(data.trades) && data.trades.length === 0);
    }
    return { accepted: false };
  }

  directCheck(data.error === undefined);
  directCheck(isOpinionDirectId(rawOrderId));
  const venueOrderId = rawOrderId;
  directCheck(
    echoedMarketId !== undefined &&
      echoedSide !== undefined &&
      echoedPrice !== undefined &&
      echoedOrderShares !== undefined &&
      echoedFilledShares !== undefined,
  );
  if (expectedOutcomeSide !== undefined) {
    directCheck(echoedOutcomeSide === expectedOutcomeSide);
  }
  directCheck(compareScaledNonNeg(echoedFilledShares, echoedOrderShares) <= 0);

  const hasFill = compareScaledNonNeg(echoedFilledShares, zeroScaled) > 0;
  if (!hasFill) {
    if (echoedFilledAmount !== undefined) {
      directCheck(compareScaledNonNeg(echoedFilledAmount, zeroScaled) === 0);
    }
    if (data.trades !== undefined) {
      directCheck(Array.isArray(data.trades) && data.trades.length === 0);
    }
  }

  let accepted: boolean;
  switch (bucket) {
    case 'open':
      directCheck(compareScaledNonNeg(echoedFilledShares, echoedOrderShares) < 0);
      accepted = true;
      break;
    case 'partial':
      directCheck(hasFill && compareScaledNonNeg(echoedFilledShares, echoedOrderShares) < 0);
      accepted = true;
      break;
    case 'filled':
      directCheck(hasFill && compareScaledNonNeg(echoedFilledShares, echoedOrderShares) === 0);
      accepted = true;
      break;
    case 'canceled':
    case 'expired':
      directCheck(compareScaledNonNeg(echoedFilledShares, echoedOrderShares) < 0);
      accepted = hasFill;
      break;
  }

  if (!hasFill) {
    return { accepted, venueOrderId };
  }

  const side = order?.side ?? echoedSide;
  const limitPrice = expectedPrice ?? echoedPrice;
  if (data.trades !== undefined) {
    const fills = parseOpinionTrades(
      data.trades,
      venueOrderId,
      side,
      limitPrice,
      echoedFilledShares,
      echoedFilledAmount,
    );
    return { accepted, venueOrderId, fills };
  }

  // Limit price alone is not evidence of an execution price; require positive filledAmount.
  directCheck(echoedFilledAmount !== undefined && echoedFilledAmount.units > 0n);
  const limitNotional = mulScaledNonNeg(echoedFilledShares, limitPrice);
  const cmpLimit = compareScaledNonNeg(echoedFilledAmount, limitNotional);
  directCheck(side === 'buy' ? cmpLimit <= 0 : cmpLimit >= 0);
  const avgPrice = scaledRatioToPrice(echoedFilledAmount, echoedFilledShares);
  return {
    accepted,
    venueOrderId,
    fills: [
      {
        fillId: venueOrderId,
        size: scaledToSafePositiveNumber(echoedFilledShares),
        price: avgPrice,
      },
    ],
  };
}

const OPINION_CANCEL_BOOL_KEYS = ['canceled', 'cancelled', 'success', 'ok'] as const;

function readStrictCancelBoolFlags(record: Record<string, unknown>): {
  hasTrue: boolean;
  hasFalse: boolean;
} {
  let hasTrue = false;
  let hasFalse = false;
  for (const key of OPINION_CANCEL_BOOL_KEYS) {
    const value = record[key];
    if (value !== undefined) {
      directCheck(typeof value === 'boolean');
      if (value) hasTrue = true;
      else hasFalse = true;
    }
  }
  return { hasTrue, hasFalse };
}

function parseDirectOpinionCancelReceipt(
  body: Record<string, unknown>,
  venueOrderId?: string,
): boolean {
  const expectedOrderId =
    venueOrderId === undefined
      ? undefined
      : (() => {
          directCheck(isOpinionDirectId(venueOrderId));
          return venueOrderId;
        })();

  const envelopeCode = validateOpinionEnvelopeCodes(body);
  const bodyFlags = readStrictCancelBoolFlags(body);
  let result: Record<string, unknown> | undefined;
  if (body.result !== undefined) {
    const parsedResult = asRecord(body.result);
    directCheck(parsedResult !== null);
    result = parsedResult;
  }

  let resultBool: boolean | undefined;
  let statusBucket: ReturnType<typeof parseOpinionStatusBucket> | undefined;
  const resultFlags =
    result !== undefined ? readStrictCancelBoolFlags(result) : { hasTrue: false, hasFalse: false };
  if (result !== undefined) {
    if (result.orderId !== undefined) {
      directCheck(isOpinionDirectId(result.orderId));
      if (expectedOrderId !== undefined) directCheck(result.orderId === expectedOrderId);
    }
    if (result.result !== undefined) {
      directCheck(typeof result.result === 'boolean');
      resultBool = result.result;
    }
    if (result.status !== undefined || result.statusEnum !== undefined) {
      statusBucket = parseOpinionStatusBucket(result);
    }
  }
  const anyTrueFlag = bodyFlags.hasTrue || resultFlags.hasTrue;
  const anyFalseFlag = bodyFlags.hasFalse || resultFlags.hasFalse;
  const isCanceledStatus = statusBucket === 'canceled';

  const hasErrorText =
    body.error !== undefined ||
    (result !== undefined && result.error !== undefined) ||
    (typeof body.errmsg === 'string' && body.errmsg.length > 0) ||
    (typeof body.msg === 'string' && body.msg.length > 0) ||
    (result !== undefined && typeof result.errmsg === 'string' && result.errmsg.length > 0) ||
    (result !== undefined && typeof result.msg === 'string' && result.msg.length > 0);

  if (envelopeCode !== 0) {
    // Non-zero venue error cannot coexist with confirmed-cancel signals.
    directCheck(resultBool !== true && !isCanceledStatus && !anyTrueFlag);
    throw Error('Invalid venue response');
  }

  if (result === null || result === undefined) {
    throw Error('Invalid venue response');
  }

  if (resultBool === true) {
    directCheck(!hasErrorText && !anyFalseFlag);
    if (statusBucket !== undefined) directCheck(isCanceledStatus);
    // The venue sends no order id here, so the reply answers our own request. An id is checked above.
    directCheck(result.orderId !== undefined || expectedOrderId !== undefined);
    return true;
  }

  if (resultBool === false) {
    directCheck(!isCanceledStatus && !anyTrueFlag);
    return false;
  }

  throw Error('Invalid venue response');
}

/**
 * Zero-hop Opinion CTF Exchange adapter for DirectSession.
 * Auto-discovers ABI-validated native `CtfOrderSigner` from `@predictefy/exec-core-node`
 * for EOA orders (`signatureType: 0`), with `ethers` SigningKey fallback when unavailable
 * or for Safe orders (`signatureType: 2`). Zeroizes key bytes on close and immediately
 * after transferring ownership to a native signer.
 */
export class OpinionDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'opinion';
  readonly origin: string;
  readonly #address: string;
  readonly #maker: string;
  readonly #taker: string;
  readonly #exchangeAddress: string;
  readonly #signatureType: 0 | 2;
  readonly #expirationSeconds: number;
  readonly #postOnly: boolean;
  readonly #now: () => number;
  #apiKey: string;
  #key = new Uint8Array(32);
  #native?: OpinionCtfNativeSigner;
  #owned = false;
  #closed = false;

  constructor(options: OpinionDirectAdapterOptions) {
    try {
      directCheck(asRecord(options) !== null);
      const {
        apiKey,
        privateKeyHex,
        address,
        safeAddress,
        signatureType = 0,
        exchangeAddress = OPINION_CTF_EXCHANGE,
        taker = ZERO_ADDRESS,
        expirationSeconds = 0,
        nativeSigner,
        postOnly = false,
      } = options;
      this.origin = directOpinionOrigin(options.origin);
      this.#now = options.nowMs ?? Date.now;
      directCheck(typeof this.#now === 'function');
      directCheck(typeof apiKey === 'string' && OPINION_API_KEY_RE.test(apiKey));
      this.#apiKey = apiKey;
      directCheck(typeof postOnly === 'boolean');
      this.#postOnly = postOnly;
      directCheck(Number.isSafeInteger(expirationSeconds) && expirationSeconds >= 0);
      this.#expirationSeconds = expirationSeconds;

      writePrivateKeyHex(privateKeyHex, this.#key);
      const derivedAddress = getAddress(computeAddress(new SigningKey(this.#key)));
      if (address !== undefined) {
        directCheck(typeof address === 'string' && isAddress(address));
        directCheck(getAddress(address) === derivedAddress);
      }
      this.#address = derivedAddress;

      directCheck(signatureType === 0 || signatureType === 2);
      this.#signatureType = signatureType;
      if (signatureType === 2) {
        directCheck(typeof safeAddress === 'string' && isAddress(safeAddress));
        const maker = getAddress(safeAddress);
        directCheck(maker.toLowerCase() !== this.#address.toLowerCase());
        this.#maker = maker;
      } else {
        directCheck(safeAddress === undefined);
        this.#maker = this.#address;
      }

      directCheck(typeof taker === 'string' && isAddress(taker));
      this.#taker = getAddress(taker);

      directCheck(typeof exchangeAddress === 'string' && isAddress(exchangeAddress));
      const canonicalExchange = getAddress(exchangeAddress);
      directCheck(
        OPINION_KNOWN_EXCHANGES.some(
          (known) => known.toLowerCase() === canonicalExchange.toLowerCase(),
        ),
      );
      this.#exchangeAddress = canonicalExchange;

      if (nativeSigner !== undefined && nativeSigner !== false) {
        // CtfOrderSigner supports self-funded EOA (signatureType 0) only.
        directCheck(signatureType === 0);
        this.#validateNativeSigner(nativeSigner);
        this.#native = nativeSigner;
        this.#owned = false;
        this.#key.fill(0);
      } else if (nativeSigner === undefined && signatureType === 0) {
        const addon: OpinionNativeAddonSurface | undefined = directNativeAddon();
        if (
          addon !== undefined &&
          addon.ABI_VERSION === 1 &&
          addon.RECORD_LEN === 192 &&
          typeof addon.CtfOrderSigner === 'function'
        ) {
          const keyCopy = new Uint8Array(32);
          keyCopy.set(this.#key);
          let created: OpinionCtfNativeSigner;
          try {
            created = new addon.CtfOrderSigner(keyCopy);
          } finally {
            keyCopy.fill(0);
          }
          this.#native = created;
          this.#owned = true;
          this.#validateNativeSigner(created);
          this.#key.fill(0);
        }
      }
    } catch {
      this.close();
      throw Error('Invalid Opinion credentials or options');
    }
  }

  #validateNativeSigner(signer: OpinionCtfNativeSigner): void {
    directCheck(
      asRecord(signer) !== null &&
        typeof signer.signOrder === 'function' &&
        typeof signer.close === 'function' &&
        (signer.closed === undefined || signer.closed === false),
    );
    if (signer.address !== undefined) {
      directCheck(typeof signer.address === 'string' && isAddress(signer.address));
      directCheck(getAddress(signer.address) === this.#address);
    }
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Opinion adapter closed');
    try {
      directCheck(
        asRecord(order) !== null &&
          asRecord(spec) !== null &&
          isOpinionDirectId(order.id) &&
          isOpinionDirectId(order.marketId) &&
          isOpinionDirectId(order.outcomeId) &&
          (order.side === 'buy' || order.side === 'sell') &&
          Number.isSafeInteger(salt) &&
          salt >= 0 &&
          spec.version === 1 &&
          spec.venue === 'opinion' &&
          spec.marketId === order.marketId &&
          spec.outcomeId === order.outcomeId &&
          (spec.exchangeContract === null ||
            (typeof spec.exchangeContract === 'string' &&
              isAddress(spec.exchangeContract) &&
              getAddress(spec.exchangeContract) === this.#exchangeAddress)),
      );
      const marketId = parsePositiveMarketId(order.marketId);
      const orderTokenId = positiveTokenId(order.outcomeId);
      const hasExtraTokenId = spec.extra !== undefined && spec.extra.tokenId !== undefined;
      let tokenId: string | null;
      if (hasExtraTokenId) {
        const extraTokenId = positiveTokenId(spec.extra?.tokenId);
        directCheck(extraTokenId !== null);
        // Reject when order.outcomeId is already a numeric token ID that conflicts with spec.extra.tokenId.
        if (orderTokenId !== null) {
          directCheck(extraTokenId === orderTokenId);
        } else {
          directCheck(!/^\d+$/.test(order.outcomeId));
        }
        tokenId = extraTokenId;
      } else {
        tokenId = orderTokenId;
      }
      directCheck(tokenId !== null);

      const priceStr = opinionDirectPlainDecimal(order.price);
      const sizeStr = opinionDirectPlainDecimal(order.size);
      const tick = parseNonNegDecimalStr(spec.tickSize);
      directCheck(tick.units > 0n && compareScaledNonNeg(tick, { units: 1n, scale: 0 }) < 0);
      const minSize = parseNonNegDecimalStr(spec.minOrderSize);
      directCheck(minSize.units > 0n);
      directCheck(
        compareScaledNonNeg(parseNonNegDecimalStr(priceStr), { units: 1n, scale: 0 }) < 0 &&
          isDecimalMultipleStr(priceStr, spec.tickSize) &&
          compareScaledNonNeg(parseNonNegDecimalStr(sizeStr), minSize) >= 0,
      );

      const sizeIntent = parseIntentDecimal(sizeStr);
      const priceIntent = parseIntentDecimal(priceStr);
      directCheck(sizeIntent !== null && priceIntent !== null);
      directCheck(sizeIntent.units !== null && priceIntent.units !== null);
      // Reject sub-6-decimal prices so rounding can never inflate signed share quantities.
      const priceQuantum = INTENT_DECIMAL_SCALE / 1_000_000n;
      directCheck(priceIntent.units % priceQuantum === 0n);
      const isBuy = order.side === 'buy';
      const legs = losslessOpinionAmounts(isBuy, sizeIntent, priceIntent);
      const signedShares = BigInt(isBuy ? legs.takerAmount : legs.makerAmount);
      const signedCollateral = BigInt(isBuy ? legs.makerAmount : legs.takerAmount);
      directCheck(signedShares > 0n && signedShares <= sizeIntent.units);
      directCheck(signedCollateral * INTENT_DECIMAL_SCALE === priceIntent.units * signedShares);
      directCheck(respectsLimit(isBuy, priceIntent.units, legs));

      const domain: OpinionCtfDomain = {
        name: OPINION_DOMAIN_NAME,
        version: OPINION_DOMAIN_VERSION,
        chainId: OPINION_CHAIN_ID,
        verifyingContract: this.#exchangeAddress,
      };
      const ctfOrder: OpinionCtfOrderInput = {
        salt: String(salt),
        maker: this.#maker,
        signer: this.#address,
        taker: this.#taker,
        tokenId,
        makerAmount: legs.makerAmount,
        takerAmount: legs.takerAmount,
        expiration: String(this.#expirationSeconds),
        nonce: '0',
        feeRateBps: '0',
        side: isBuy ? 0 : 1,
        signatureType: this.#signatureType,
      };
      const message = orderMessage({
        ...ctfOrder,
        side: isBuy ? '0' : '1',
        signatureType: this.#signatureType === 0 ? '0' : '2',
      });
      const digest = TypedDataEncoder.hash(domain, ETHERS_OPINION_ORDER_TYPES, message);

      let signature: string;
      if (this.#native) {
        directCheck(this.#native.closed === undefined || this.#native.closed === false);
        const signed = this.#native.signOrder(domain, ctfOrder);
        if (this.#closed) throw Error('Opinion adapter closed');
        directCheck(
          asRecord(signed) !== null &&
            typeof signed.digest === 'string' &&
            DIGEST_RE.test(signed.digest) &&
            signed.digest.toLowerCase() === digest.toLowerCase() &&
            typeof signed.signer === 'string' &&
            isAddress(signed.signer) &&
            getAddress(signed.signer) === this.#address,
        );
        signature = signed.signature;
      } else {
        if (this.#closed) throw Error('Opinion adapter closed');
        signature = new SigningKey(this.#key).sign(digest).serialized;
        if (this.#closed) throw Error('Opinion adapter closed');
      }

      assertCanonicalLowSSignature(signature);
      directCheck(recoverAddress(digest, signature) === this.#address);

      const nowMs = this.#now();
      if (this.#closed) throw Error('Opinion adapter closed');
      directCheck(Number.isSafeInteger(nowMs) && nowMs > 0);
      const timestamp = Math.floor(nowMs / 1_000);
      directCheck(Number.isSafeInteger(timestamp) && timestamp > 0);

      const body = JSON.stringify({
        salt: ctfOrder.salt,
        topicId: marketId,
        maker: ctfOrder.maker,
        signer: ctfOrder.signer,
        taker: ctfOrder.taker,
        tokenId: ctfOrder.tokenId,
        makerAmount: ctfOrder.makerAmount,
        takerAmount: ctfOrder.takerAmount,
        expiration: ctfOrder.expiration,
        nonce: ctfOrder.nonce,
        feeRateBps: ctfOrder.feeRateBps,
        side: String(ctfOrder.side),
        signatureType: String(ctfOrder.signatureType),
        signature,
        sign: signature,
        contractAddress: '',
        currencyAddress: OPINION_USDT_BSC,
        price: priceStr,
        tradingMethod: 2,
        timestamp,
        safeRate: '0',
        orderExpTime: ctfOrder.expiration,
        postOnly: this.#postOnly,
      });

      if (this.#closed) throw Error('Opinion adapter closed');
      return {
        method: 'POST' as const,
        path: OPINION_DIRECT_ORDER_PATH,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          apikey: this.#apiKey,
        },
        body,
      };
    } catch (error) {
      if (this.#closed) throw Error('Opinion adapter closed');
      throw error instanceof Error && error.message === 'Opinion adapter closed'
        ? error
        : Error('Opinion order signing failed');
    }
  }

  parseOrder(response: VenueResponse, order?: Readonly<DirectOrder>): OrderResult {
    const { body, refused } = directRefusableReceipt(response);
    try {
      return parseDirectOpinionOrderReceipt(body, refused, order);
    } catch {
      throw Error('Invalid venue response');
    }
  }

  signCancel(venueOrderId: string) {
    if (this.#closed) throw Error('Opinion adapter closed');
    try {
      directCheck(isOpinionDirectId(venueOrderId));
      const body = JSON.stringify({ orderId: venueOrderId });
      if (this.#closed) throw Error('Opinion adapter closed');
      return {
        method: 'POST' as const,
        path: OPINION_DIRECT_CANCEL_PATH,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          apikey: this.#apiKey,
        },
        body,
      };
    } catch {
      if (this.#closed) throw Error('Opinion adapter closed');
      throw Error('Opinion cancel signing failed');
    }
  }

  parseCancel(response: VenueResponse, venueOrderId?: string): boolean {
    const body = directReceipt(response);
    try {
      return parseDirectOpinionCancelReceipt(body, venueOrderId);
    } catch {
      throw Error('Invalid venue response');
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#apiKey = '';
    this.#key.fill(0);
    const signer = this.#native;
    this.#native = undefined;
    const owned = this.#owned;
    this.#owned = false;
    try {
      if (owned && typeof signer?.close === 'function') signer.close();
    } catch {
      throw Error('Opinion signer close failed');
    }
  }
}
