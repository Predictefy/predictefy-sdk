import { TypedDataEncoder, getAddress, isAddress, verifyTypedData } from 'ethers';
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
  respectsLimit,
  type IntentDecimal,
} from './lossless-decimal.js';
import { buildQuery, resolveFetch } from './shared.js';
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
  code?: number;
  errno?: number;
  msg?: string;
  errmsg?: string;
  result?: T;
}

interface OpinionOrderList {
  total?: number;
  list?: OpinionOrderData[];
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

function unwrapOpinionEnvelope<T>(raw: unknown, label: string): T {
  const response = asRecord(raw) as OpinionEnvelope<T> | null;
  const code = response?.errno ?? response?.code;
  if (!response || code !== 0 || response.result === undefined) {
    throw invalidResponse(`Opinion ${label} response was unsuccessful or incomplete`);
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
  private readonly credentials?: OpinionVenueCredentials;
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
    this.credentials = opts.credentials;
    this.clock = opts.clock ?? Date.now;
    this.buildOrder = opts.buildOrder;
    this.reserveOrder = opts.reserveOrder;
    this.ackOrder = opts.ackOrder;
  }

  /** Whether this SDK instance has a user API key for direct owner requests. */
  isConfigured(): boolean {
    return Boolean(this.credentials?.apiKey);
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
    const response = asRecord(raw) as OpinionEnvelope<OpinionOrderDetail> | null;
    const responseCode = response?.errno ?? response?.code;
    if (typeof responseCode === 'number' && responseCode !== 0) {
      throw invalidResponse('Opinion order-create response was unsuccessful or incomplete');
    }
    let order: AccountOpenOrderRow;
    try {
      const result = unwrapOpinionEnvelope<OpinionOrderDetail>(raw, 'order-create');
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
    const result = unwrapOpinionEnvelope<OpinionOrderDetail>(raw, 'order-detail');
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
    const result = unwrapOpinionEnvelope<OpinionCancelDetail>(raw, 'order-cancel');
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
          chainId: this.credentials?.chainId ?? OPINION_CHAIN_ID,
          status,
        },
        apiKey,
      );
      const total = result.total;
      if (
        !Array.isArray(result.list) ||
        typeof total !== 'number' ||
        !Number.isInteger(total) ||
        total < 0
      ) {
        throw invalidResponse('Opinion order list omitted required total or list fields');
      }
      rows.push(...normalizeOpinionOrders(result.list));
      if (result.list.length < OPINION_ORDER_PAGE_SIZE || rows.length >= total) return rows;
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
    return unwrapOpinionEnvelope<T>(raw, 'owner-order');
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
    const result = unwrapOpinionEnvelope<{ data?: unknown }>(raw, 'market-detail');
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
    if (this.credentials?.apiKey) return this.credentials.apiKey;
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

    throw new NetworkError({
      status: response.status,
      code: 'VENUE_HTTP_ERROR',
      message: `Opinion OpenAPI request failed with HTTP ${response.status}`,
      retryable: response.status === 429 || response.status >= 500,
      exchange: 'opinion',
    });
  }
}
