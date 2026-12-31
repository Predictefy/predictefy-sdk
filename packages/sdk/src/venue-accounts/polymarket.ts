import { createHmac as directCreateHmac } from 'node:crypto';
import { selectPolymarketIdentity } from '../polymarket-protocol.js';
import {
  computeAddress as directComputeAddress,
  getAddress as directGetAddress,
  SigningKey as DirectSigningKey,
  ZeroAddress as DirectZeroAddress,
  ZeroHash as DirectZeroHash,
} from 'ethers';
import { toScaledDecimal as directToScaledDecimal } from '../direct/scaled-decimal.js';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import { originOf } from '../direct-transport/venue-origin.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import { validId as directValidId } from '../direct-transport/wal-state.js';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  priceUnits as directPriceUnits,
  quantity as directQuantity,
  receipt as directReceipt,
  type NativeAddon as DirectNativeAddon,
  type PolymarketSigner as DirectPolymarketSigner,
} from '../direct-transport/adapters/shared.js';
import {
  TypedDataEncoder,
  computeHmac,
  concat,
  decodeBase64,
  encodeBase64,
  hexlify,
  isAddress,
  keccak256,
  parseUnits,
  recoverAddress,
  toBeHex,
  toUtf8Bytes,
  verifyTypedData,
} from 'ethers';
import {
  DirectExecutionOutcomeUnknownError,
  NetworkError,
  NotSupportedError,
  PredictefyError,
  ValidationError,
  WalletApprovalRequiredError,
  type PredictefyErrorInit,
} from '../errors.js';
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
import { reportOrderState, reportPlacedOrder, sdkVolumeAmount } from '../volume-observations.js';
import type { SdkVolumeReporter } from '../volume-reporter.js';
import type { AccountBalance, AccountPosition, PolymarketVenueCredentials } from './types.js';
import { equalCanonicalJson } from './canonical-json.js';
import {
  isEvmAddress,
  missingErc1155Operators,
  namesErc1155ApprovalGap,
  normalizeErc1155OrderSide,
  readErc1155OperatorApprovals,
} from './erc1155-approval.js';
import { LruCache } from './lru-cache.js';
import {
  INTENT_DECIMAL_SCALE,
  parseIntentDecimal,
  respectsLimit,
  type IntentDecimal,
  subtractDecimal,
} from './lossless-decimal.js';
import {
  accountBaseUrl,
  buildQuery,
  fetchVenueJson,
  finiteNumber,
  requireAddress,
  resolveFetch,
} from './shared.js';

const DEFAULT_POLYMARKET_DATA_API_URL = 'https://data-api.polymarket.com';
export const POLYMARKET_CLOB_URL = 'https://clob.polymarket.com';
export const POLYMARKET_GAMMA_URL = 'https://gamma-api.polymarket.com';
const OPEN_ORDERS_PATH = '/data/orders';
const CREATE_API_KEY_PATH = '/auth/api-key';
const DERIVE_API_KEY_PATH = '/auth/derive-api-key';
const ORDER_PATH = '/order';
const INITIAL_CURSOR = 'MA==';
const END_CURSOR = 'LTE=';
const MAX_OPEN_ORDER_PAGES = 100;
const POLYMARKET_SERVER_BUILD_VERSION = 2;
// Exported so the CLOB signing-envelope registry pins ONE copy of the deployed domain.
export const POLYMARKET_CHAIN_ID = 137;
export const POLYMARKET_DOMAIN_NAME = 'Polymarket CTF Exchange';
export const POLYMARKET_DOMAIN_VERSION = '2';
export const POLYMARKET_CTF_EXCHANGE = '0xE111180000d2663C0091e4f400237545B87B996B';
export const POLYMARKET_NEG_RISK_CTF_EXCHANGE = '0xe2222d279d744050d28e00520010520000310F59';
const POLYMARKET_CTF_EXCHANGE_LOWER = POLYMARKET_CTF_EXCHANGE.toLowerCase();
const POLYMARKET_NEG_RISK_CTF_EXCHANGE_LOWER = POLYMARKET_NEG_RISK_CTF_EXCHANGE.toLowerCase();
const CLOB_AUTH_MESSAGE = 'This message attests that I control the given wallet';
const UINT_RE = /^(0|[1-9]\d*)$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const DEPOSIT_WALLET_SIG_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const DASH_UNDERSCORE_RE = /[-_]/g;
const HORIZONTAL_WS_RE = /[^\S\n]+/g;
const UNBOUNDED_WORD_RE = /\bunbounded\b/g;
const WHITESPACE_RE = /\s/;
const LEADING_QUOTE_RE = /^\\*["']/;
const ZERO_AMOUNT_RE = /^[+-]?0*\.?0*$/;
const SPACE_DASH_RE = /[ -]/g;
const JSON_CHARS_RE = /[{["]/;
const DIRECT_PRIVKEY_RE = /^(?:0x)?[\da-fA-F]{64}$/;
const DIRECT_SECRET_RE = /^[\w+/-]+={0,2}$/;
const DIRECT_TOKEN_ID_RE = /^(0|[1-9]\d{0,77})$/;
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const POLYMARKET_COLLATERAL_DECIMALS = 6;
const UINT256_LIMIT = 1n << 256n;
const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);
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

const POLYMARKET_BUILD_KEYS = new Set([
  'idempotencyKey',
  'intent',
  'outcome',
  'asset',
  'outcomeSide',
  'isBuy',
  'price',
  'size',
  'owner',
  'funder',
  'signatureType',
  'expiresAt',
  'metadata',
  'builder',
  'postOnly',
]);

// A market's tick size is server-resolved. Intent validation accepts only an amount pair that the
// official rounding algorithm can produce under one of the CLOB's supported tick configurations.
const POLYMARKET_ROUNDING_CONFIGS = [
  { price: 1, size: 2, amount: 3 },
  { price: 2, size: 2, amount: 4 },
  { price: 3, size: 2, amount: 5 },
  { price: 4, size: 2, amount: 6 },
] as const;

// SOURCE-READY, NOT LIVE-PROVEN: official endpoint shapes plus cross-package fixture/byte tests
// cover this path. Complete one eligible-wallet derive -> submit -> status -> cancel pass before
// describing it as production-live; tests must never place a real order.

/** Official Polymarket L1 credential-auth domain (current docs, verified 2026-08-14). */
export const POLYMARKET_CLOB_AUTH_DOMAIN = {
  name: 'ClobAuthDomain',
  version: '1',
  chainId: POLYMARKET_CHAIN_ID,
} as const;

/** Official `ClobAuth` fields used to create or derive one wallet's L2 credentials. */
export const POLYMARKET_CLOB_AUTH_TYPES = {
  ClobAuth: [
    { name: 'address', type: 'address' },
    { name: 'timestamp', type: 'string' },
    { name: 'nonce', type: 'uint256' },
    { name: 'message', type: 'string' },
  ],
} as const;

// Ported from the execution service's Polymarket order module. The published SDK cannot import
// the private execution package, so a cross-package test pins the exact order and relay bytes.
const POLYMARKET_ORDER_TYPES = {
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
} as const;

const POLYMARKET_EIP712_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
  ...POLYMARKET_ORDER_TYPES,
} as const;

type EthersTypedDataTypes = Record<string, Array<{ name: string; type: string }>>;
const ETHERS_POLYMARKET_ORDER_TYPES = POLYMARKET_ORDER_TYPES as unknown as EthersTypedDataTypes;
const ETHERS_POLYMARKET_AUTH_TYPES = POLYMARKET_CLOB_AUTH_TYPES as unknown as EthersTypedDataTypes;

export const POLYMARKET_TYPED_DATA_SIGN_TYPES = {
  TypedDataSign: [
    { name: 'contents', type: 'Order' },
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
    { name: 'salt', type: 'bytes32' },
  ],
  Order: POLYMARKET_ORDER_TYPES.Order,
} as const;
const ETHERS_TYPED_DATA_SIGN_TYPES: EthersTypedDataTypes = {
  TypedDataSign: POLYMARKET_TYPED_DATA_SIGN_TYPES.TypedDataSign.map((f) => ({ ...f })),
  Order: POLYMARKET_TYPED_DATA_SIGN_TYPES.Order.map((f) => ({ ...f })),
};

const POLYMARKET_TYPED_DATA_SIGN_EIP712_TYPES = {
  EIP712Domain: POLYMARKET_EIP712_TYPES.EIP712Domain,
  ...POLYMARKET_TYPED_DATA_SIGN_TYPES,
} as const;

const POLYMARKET_ORDER_ENCODER = TypedDataEncoder.from(ETHERS_POLYMARKET_ORDER_TYPES);
const POLYMARKET_TYPED_DATA_SIGN_ENCODER = TypedDataEncoder.from(ETHERS_TYPED_DATA_SIGN_TYPES);
const POLYMARKET_CTF_DOMAIN_HASH = TypedDataEncoder.hashDomain({
  name: POLYMARKET_DOMAIN_NAME,
  version: POLYMARKET_DOMAIN_VERSION,
  chainId: POLYMARKET_CHAIN_ID,
  verifyingContract: POLYMARKET_CTF_EXCHANGE,
});
const POLYMARKET_NEG_RISK_DOMAIN_HASH = TypedDataEncoder.hashDomain({
  name: POLYMARKET_DOMAIN_NAME,
  version: POLYMARKET_DOMAIN_VERSION,
  chainId: POLYMARKET_CHAIN_ID,
  verifyingContract: POLYMARKET_NEG_RISK_CTF_EXCHANGE,
});
const POLYMARKET_ORDER_TYPE_BYTES = toUtf8Bytes(POLYMARKET_ORDER_ENCODER.encodeType('Order'));
const POLYMARKET_ORDER_TYPE_SUFFIX_HEX =
  hexlify(POLYMARKET_ORDER_TYPE_BYTES).slice(2) +
  toBeHex(POLYMARKET_ORDER_TYPE_BYTES.length, 2).slice(2);

const POLYMARKET_ORDER_KEY_SET = new Set([
  'salt',
  'maker',
  'signer',
  'tokenId',
  'makerAmount',
  'takerAmount',
  'side',
  'signatureType',
  'timestamp',
  'metadata',
  'builder',
  'expiration',
]);
const POLYMARKET_DOMAIN_KEY_SET = new Set(['name', 'version', 'chainId', 'verifyingContract']);
const POLYMARKET_MESSAGE_KEY_SET = new Set([
  'salt',
  'maker',
  'signer',
  'tokenId',
  'makerAmount',
  'takerAmount',
  'side',
  'signatureType',
  'timestamp',
  'metadata',
  'builder',
]);

function polymarketDomainHash(domain: {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}): string {
  if (
    domain.chainId === POLYMARKET_CHAIN_ID &&
    domain.name === POLYMARKET_DOMAIN_NAME &&
    domain.version === POLYMARKET_DOMAIN_VERSION
  ) {
    const lower = domain.verifyingContract.toLowerCase();
    if (lower === POLYMARKET_CTF_EXCHANGE_LOWER) return POLYMARKET_CTF_DOMAIN_HASH;
    if (lower === POLYMARKET_NEG_RISK_CTF_EXCHANGE_LOWER) return POLYMARKET_NEG_RISK_DOMAIN_HASH;
  }
  return TypedDataEncoder.hashDomain(domain);
}

export function polymarketDepositWalletSignatureSuffix(
  order: {
    maker: string;
    signer: string;
    tokenId: string;
    makerAmount: string;
    takerAmount: string;
    side: string;
    signatureType: string;
    salt: string;
    timestamp: string;
    metadata: string;
    builder: string;
  },
  domain: { name: string; version: string; chainId: number; verifyingContract: string },
): string {
  const domainHash = polymarketDomainHash(domain);
  const structHash = POLYMARKET_ORDER_ENCODER.hash(orderMessage(order as PolymarketServerOrder));
  return `0x${domainHash.slice(2)}${structHash.slice(2)}${POLYMARKET_ORDER_TYPE_SUFFIX_HEX}`;
}

function polymarketDepositWalletInnerDigest(
  order: PolymarketServerOrder,
  domain: { name: string; version: string; chainId: number; verifyingContract: string },
): string {
  const domainHash = polymarketDomainHash(domain);
  const structHash = POLYMARKET_TYPED_DATA_SIGN_ENCODER.hash({
    contents: orderMessage(order),
    name: 'DepositWallet',
    version: '1',
    chainId: domain.chainId,
    verifyingContract: order.maker,
    salt: ZERO_BYTES32,
  });
  return keccak256(concat(['0x1901', domainHash, structHash]));
}

interface PolymarketServerOrder {
  salt: string;
  maker: string;
  signer: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  side: '0' | '1';
  signatureType: '0' | '1' | '2' | '3';
  timestamp: string;
  metadata: string;
  builder: string;
  expiration: string;
}

interface ParsedPolymarketServerOrder {
  order: PolymarketServerOrder;
  domain: {
    name: string;
    version: string;
    chainId: number;
    verifyingContract: string;
  };
  message: Record<string, unknown>;
  orderType: 'GTC' | 'GTD' | 'FAK' | 'FOK';
  /** Maker-only relay flag; outside the signed order. Absent unless the artifact says true. */
  postOnly?: boolean;
  marketId?: string;
  /** EOA signer for deposit wallet (signatureType 3) orders; the wallet is order.maker/signer. */
  owner?: string;
}

/** Required L2 credentials returned by Polymarket's create/derive endpoints. */
export interface PolymarketApiCredentials {
  apiKey: string;
  secret: string;
  passphrase: string;
}

/** Exact plain-order fields accepted by the Polymarket server builder; venue is fixed locally. */
export interface PolymarketDirectCreateOrderParams {
  idempotencyKey?: string;
  intent?: 'order';
  asset?: string | number;
  outcome?: string | number;
  outcomeSide?: 'YES' | 'NO';
  isBuy: boolean;
  price: number | string;
  size: number | string;
  owner: string;
  /** Inventory-holding Proxy/Safe maker for signature types 1/2, or deposit wallet for type 3. */
  funder?: string;
  signatureType?: 0 | 1 | 2 | 3;
  expiresAt?: number | string;
  metadata?: string;
  builder?: string;
  /** Maker-only on the GTC/GTD limit order; relayed beside the signed order. */
  postOnly?: boolean;
}

/** Explicit account context required by every authenticated Polymarket CLOB operation. */
export interface PolymarketAccountAuth {
  address: string;
  /** Required when credentials must be derived or read from the signer-bound cache. */
  signer?: ClobTypedDataSigner;
}

export interface PolymarketOpenOrdersFilter {
  /** Polymarket market condition ID. */
  marketId?: string;
  /** CLOB token ID. Requires `marketId`: Polymarket `GET /data/orders` rejects it alone (from 2026-12-14). */
  assetId?: string;
}

export interface PolymarketDirectOrderSubmission {
  executionId?: string;
  orderId: string;
  status: string;
  raw: unknown;
  acknowledged: boolean;
  acknowledgmentError?: string;
}

export interface PolymarketDirectOrderStatus {
  orderId: string;
  status: string;
  filled: number;
  remaining: number;
  raw: unknown;
}

export interface PolymarketDirectCancelResult {
  orderId: string;
  canceled: boolean;
  reason: string | null;
  raw: unknown;
}

export type PolymarketBuildOrder = (params: ExecClobBuildOrderParams) => Promise<ExecutionDTO>;

export interface PolymarketMarketTokenMapping {
  readonly marketId: string;
  readonly conditionId: string;
  readonly yesTokenId: string;
  readonly noTokenId: string;
  readonly negRisk: boolean;
}

export type PolymarketMarketTokenMappingResolver = (
  marketId: string,
) => Promise<PolymarketMarketTokenMapping>;

const DEFAULT_CREDENTIAL_CACHE_MAX_ENTRIES = 256;

interface CachedPolymarketCredentials {
  account: string;
  signerAddress: string;
  credentials: PolymarketApiCredentials;
}

function invalidServerOrder(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'INVALID_CLOB_UNSIGNED_PAYLOAD',
    message: `Polymarket server-built order ${message}`,
    retryable: false,
    exchange: 'polymarket',
  });
}

function invalidVenueResponse(message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message,
    retryable: false,
    exchange: 'polymarket',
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

function clobNetworkError(cause: unknown): NetworkError {
  const error = new NetworkError({
    status: 0,
    code: 'VENUE_NETWORK_ERROR',
    message: 'Polymarket CLOB request failed',
    retryable: true,
    exchange: 'polymarket',
  });
  const code = systemErrorCode(cause);
  if (code && PRE_SEND_NETWORK_CODES.has(code)) definitiveOutcomeErrors.add(error);
  return error;
}

/** A failed signed POST may already be a live order. Only a definitive pre-send or 4xx is safe. */
// ---------------------------------------------------------------------------------------------
// Max-pUSD approval detection (Polymarket NEX Dec 29). Mirrors the detector in
// packages/venues/src/polymarket-funding.ts (the SDK cannot depend on @predictefy/venues);
// sdk/test/polymarket-nex-cutover.test.ts runs both over one corpus to keep them in parity.
// Predictefy never silently broadens finite wallet approvals: callers get an explicit prompt
// naming pUSD and only the spender(s) verified from the order's own exchange.
// ---------------------------------------------------------------------------------------------

export const POLYMARKET_MAX_PUSD_APPROVAL_ERROR_CODE =
  'POLYMARKET_MAX_PUSD_APPROVAL_REQUIRED' as const;

export const POLYMARKET_APPROVAL_CONTRACTS = {
  chainId: 137,
  pusd: '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB',
  ctfExchange: '0xE111180000d2663C0091e4f400237545B87B996B',
  negRiskExchange: '0xe2222d279d744050d28e00520010520000310F59',
  negRiskAdapter: '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296',
} as const;

export type PolymarketApprovalExchange = 'ctf' | 'neg_risk';

const UINT256_MAX_DECIMAL = (2n ** 256n - 1n).toString();
const UINT256_MAX_HEX = '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

// Machine codes accepted from generic code fields. Each one names approval or allowance
// explicitly, so a limit code such as "max_pusd" (an order-size cap) never reads as an
// unlimited-approval requirement.
const MAX_PUSD_STRUCTURED_CODES = new Set([
  'max_pusd_approval',
  'max-pusd-approval',
  'max_pusd_allowance',
  'max-pusd-allowance',
  'max_pusd_approval_required',
  'max-pusd-approval-required',
  'polymarket_max_pusd_approval_required',
  'max_allowance_required',
  'max_approval_required',
  'unlimited_pusd_approval',
  'infinite_pusd_approval',
  'max_uint256_approval',
]);

const MAX_PUSD_AMOUNT_TOKENS = new Set([
  'max',
  'max-pusd',
  'max_pusd',
  'maxpusd',
  'unlimited',
  'infinite',
  'infinity',
  'maxuint256',
  'max_uint256',
  'uint256.max',
  'uint256_max',
  UINT256_MAX_DECIMAL,
  UINT256_MAX_HEX,
]);

// Free text must name all three parts in ONE sentence, in any order: unlimited evidence, pUSD,
// and approval or allowance language. That matches "max-pUSD approval required" and
// "pUSD allowance must be unlimited", but not "Max pUSD order size exceeded" (no approval words).
// Text is lowercased and "-" / "_" become spaces before these run, so "max_pusd" reads "max pusd".
// Words that alone prove an unlimited allowance. A bare "uint256" is only a type, so it is absent.
// Hex counts only as all 64 "f" digits or a visible abbreviation ("0xffff...ffff"), because a
// plain "0xffffffff" is a finite 32-bit amount. "unbounded" follows the "max" rules below.
const UNLIMITED_WORD_RE =
  /\b(?:unlimited|infinite|max ?uint(?:256)?|uint256 ?max)\b|type\(uint256\)\.max|uint256\.max|\b2 ?(?:\^|\*\*) ?256\b|\b0x(?:f{64}|f{4,}(?:\.\.\.|…)f*)(?!\w)|\b115792089237316195423570985008687907853269984665640564039457584007913129639935\b/;
// "max" or "maximum" never counts alone, because venues also use it for caps ("Maximum pUSD
// allowance exceeded"). One clause must demand the maximum approval in one of these closed forms.
// No other word may stand between "max" and the approval, so a new adjective never matches.
const MAX_DEMAND_PATTERNS = [
  // "max pUSD approval is required"
  /\bmax(?:imum)?(?: ?p ?usd)?(?: token| wallet)? (?:approvals?|allowance)(?: (?:for|of|on) p ?usd)?(?: (?:is|are|still|now))* (?:required|needed|necessary|missing)\b/,
  // "max pUSD approval must be granted"
  /\bmax(?:imum)?(?: ?p ?usd)?(?: token| wallet)? approvals?(?: (?:for|of|on) p ?usd)? must be (?:set|granted|given|approved)\b/,
  // "trading is disabled until max pUSD approval is set"
  /\b(?:until|unless|before)(?: (?:an?|the|your))* max(?:imum)?(?: ?p ?usd)?(?: token| wallet)? approvals?(?: is)? (?:set|granted|given|approved)\b/,
  // "requires max allowance on pUSD", "cannot trade without max pUSD approval"
  /\b(?:requires?|needs?|without)(?: (?:an?|the|your|explicit))* max(?:imum)?(?: ?p ?usd)?(?: token| wallet)? (?:approvals?|allowance)\b/,
  // "grant the maximum pUSD approval"
  /\b(?:set|grant|give|provide)(?: (?:an?|the|your|explicit))* max(?:imum)?(?: ?p ?usd)?(?: token| wallet)? approvals?\b/,
  // "approve max pUSD"
  /\bapprove(?: the)? max(?:imum)? ?p ?usd(?= ?(?:$|[^\w ]| (?:before|to|or|and|so|first|until)\b))/,
  // "pUSD approval must be set to the maximum"
  /\b(?:approvals?|allowance)(?: \w+){0,4} (?:must|should|(?:needs?|has|have) to) be (?:(?:set|raised|increased) to )?(?:the )?max(?:imum)?(?: ?p ?usd)?(?: (?:amount|value|approval|allowance))?(?= ?(?:$|[^\w ]| (?:before|to|or|and|so|first|until)\b))/,
  // "set pUSD allowance to the maximum"
  /\b(?:set|raise|increase|approve|grant)(?: \w+){0,4} (?:approvals?|allowance) to (?:the )?max(?:imum)?(?: ?p ?usd)?(?: (?:amount|value|approval|allowance))?(?= ?(?:$|[^\w ]| (?:before|to|or|and|so|first|until)\b))/,
];
// A clause that compares or limits an amount is a cap message, whatever words surround "maximum".
// "limit order" is an order type, not a cap.
const CAP_RE =
  /\b(?:exceed\w*|above|over|past|beyond|below|under|within|than|reach(?:ed|es)?|hit|limit(?! orders?\b)(?:s|ed)?|cap(?:s|ped)?|(?:order|trade|position) sizes?|notional)\b/;
// Colons and commas separate the reason from the demand: "Order exceeds allowance: max pUSD
// approval required".
const CLAUSE_SPLIT_RE = /[,:]/;
// Only for a refusal that precedes "without" (stripRequirementClauses). It never proves a demand.
const MAX_WORD_RE = /\bmax(?:imum)?(?=\b|p ?usd\b)|\bunbounded\b/;
// A standalone number; digits inside a word ("uint256") or a power ("2^256") do not count.
const FINITE_AMOUNT_RE = /(?<![\w.^*])\d[\d,]*(?:\.\d+)?(?![\w^*])/;
const PUSD_WORD_RE = /(?:\b|(?<=max))p ?usd\b/;
const APPROVAL_WORD_RE = /\b(?:approv\w*|allowance)\b/;
// A sentence that also names another token may ask for that token's approval, so it never prompts.
const OTHER_TOKEN_RE = /\b(?:usdce?|usdt|dai)\b/;
// Sentence breaks: after ";", "!", "?", a newline, or a period that ends a sentence (not
// "uint256.max"). Each sentence keeps its end mark, so a question can be told from a statement.
const SENTENCE_SPLIT_RE = /(?<=[;!?\n])|(?<=\.)(?=\s|$)/;
// A denial in any sentence cancels the whole text ("Max pUSD approval required? No.").
const DENIAL_RE =
  /(?:^|[.;!?\n])\s*(?:no|nope|false|none)\s*(?:[.,;!?\n]|$)|\bnot (?:required|needed|necessary)\b|\balready approved\b|\bunnecessary\b/;
// The same denial written as a key and a value: "approval required: false", "required = no" or
// `"approvalRequired":false`. "allowance" and "approved" are absent because "allowance: none" and
// "approved: false" report a missing approval, which is a reason to prompt.
const KEY_VALUE_DENIAL_RE =
  /(?:requir\w*|needed|necessary)["'\\\s]*(?:[:=?(>]+|\bis\b)["'\\\s]*(?:false|no|none|nope|n|0(?![\w]|\.\d))(?!\w)|(?:requir\w*|needed|necessary) +false\b|approvals?["'\\\s]*[:=?(>]+["'\\\s]*(?:false|no|nope)\b/;
// Other wording that denies the approval itself. A bare "not" is not enough here: "approval is not
// granted" and "cannot be placed until approval is set" both still ask for the approval.
const APPROVAL_DENIAL_RE =
  /(?:\b(?:not|never|no longer)|n['\u2019]t) (?:(?:be|currently|strictly|actually|really|longer) )*(?:requir\w*|need(?:ed|s)?|necessary|mandatory)\b|\bno (?:(?:max(?:imum)?|unlimited|infinite|p ?usd|maxpusd|uint256|additional|further|wallet|token|such) )*(?:approval|allowance)s? (?:(?:is|are|was|currently) )*(?:required|needed|necessary)\b|\b(?:approv\w*|allowance)s? (?:\w+ )?(?:not|cannot|never|\w+n['\u2019]t) (?:be )?(?:permitted|allowed|supported|unlimited|infinite|max(?:imum)?)\b|\b(?:approv\w*|allowance)s? (?:(?:is|are|was|has been) )?(?:optional|waived|prohibited|forbidden|disallowed)\b|\balready granted\b/;
// Advice or statements that no approval is needed: "No need to approve", "need not approve", "do
// not grant", "avoid setting". "allowance was never set" reports a missing approval, so it is not
// a denial (Codex R2 on 1245).
const NO_NEED_RE =
  /\bno (?:need|requirement|necessity)\b|\bneed not\b|\bneedn['\u2019]?t\b|\b(?:isnt|arent|doesnt|dont|wont) (?:(?:be|currently|strictly|actually|really) )*(?:requir\w*|need(?:ed|s)?|necessary|mandatory)\b|(?:\bnot|n['\u2019]t|\bdont|\bdoesnt) have to\b|(?:\b(?:do|should|must) not|\b(?:do|should|must)n['\u2019]t|\bdont) (?:\w+ )?(?:approve|grant|set|authorize)\b|(?<!\b(?:was|is|were|are|been|has|have|had|approvals?|allowances?) )\bnever (?:approve|grant|set|authorize)\b|\bavoid (?:approving|granting|setting|authorizing)\b|\bno (?:\w+ ){0,4}(?:approval|allowance)s? (?:for|of|from|on) (?:\w+ ){1,4}(?:is|are) (?:required|needed|necessary)\b/;
// "You can trade without approving max pUSD" denies the need, but "Cannot trade without approving
// max pUSD" states it, so a refusal earlier in the same clause cancels this match.
const WITHOUT_DENIAL_RE =
  /\bwithout (?:requiring|needing|having to)\b|(?<!(?:\b(?:cannot|cant|not|never|unable|impossible|fail\w*|reject\w*|refus\w*|block\w*|denied)\b|n['\u2019]t\b)[^.,:;!?\n]*)\bwithout (?:approving|setting|granting|authorizing)\b/;
// The approval itself is off or optional. "Trading is disabled until max pUSD approval is set" is
// still a requirement, so the word must describe the approval or be the whole value of a field.
const APPROVAL_OFF_RE =
  /\b(?:approv\w*|allowance|max(?:imum)?|maxpusd|unlimited|infinite)\b(?:(?!\b(?:requir\w*|need\w*|must|missing|before|until|because|so|or|and)\b)[^.:;!?\n])*\b(?:disabled|not enabled|unsupported|optional)\b|\b(?:disabled|unsupported|optional):? (?:(?!(?:until|unless|without|for|because)\b)\w+ ){0,4}(?:approval|allowance)s?\b|(?:^|: ?)(?:disabled|not enabled|unsupported|optional)[.!]?$/;
// The wallet already has what it needs. "Insufficient", "does not have sufficient" and "until the
// allowance is sufficient" report a missing approval instead, so they never match.
const SUFFICIENT_RE =
  /(?<!(?:\b(?:not|no|cannot|without|lacks?|lacking|until|unless|if|requires?|needs?|must|ensure|missing|grant|set)\b|n['\u2019]t\b)[^.:;!?\n]*)(?:\bsufficient (?:(?:max(?:imum)?|unlimited|p ?usd|token|wallet) )*(?:allowance|approval)s?\b(?! (?:(?:is|are) )?(?:required|needed|necessary|missing|not)\b)|\b(?:allowance|approval)s? (?:is|are) (?:(?:already|currently) )?(?:sufficient|enough)\b)|\balready authorized\b/;
// The approval itself is refused or capped: "unlimited pUSD approvals are blocked", "Polymarket
// rejects unlimited pUSD approvals", "use a finite allowance". The word must describe the approval,
// because "Polymarket rejected: max pUSD approval required" still asks for one (1249 Codex R1 P1).
// A cap is not a refusal only when later text explicitly requires the unlimited or max approval, as
// in "allowance is finite, unlimited pUSD approval required". A bare "must" is not enough, because
// "approvals are capped, you must reduce the allowance" is still a refusal (1249 Codex R2 P1).
const APPROVAL_REFUSED_RE =
  /\b(?:approvals?|allowances?|max(?:imum)?|maxpusd|unlimited|infinite)\b(?:(?:(?!\b(?:requir\w*|need\w*|must|missing|before|until|unless|because|since|if|so|or|avoid|prevent)\b)[^.,:;!?\n])*\b(?:is|are|was|were|be|been|being|gets?))? (?:(?:\w+ly|now|being) )*(?:(?:blocked|rejected|refused|restricted|disabled|unsupported|banned|declined)\b|(?:finite|capped|bounded|limited)\b(?![^\n]*\b(?:(?:unlimited|infinite|max(?:imum)?|maxpusd)(?: (?:p ?usd|uint256|token|wallet|approvals?|allowances?|is|are))* (?:required|needed|must be (?:granted|set|approved))|(?:requires?|needs?|must)(?: (?:to|be|an?|the|set|grant|approve))* (?:unlimited|infinite|max(?:imum)? ?p ?usd approvals?))\b))|\b(?:block|reject|refus|restrict|disabl|bann?|declin)(?:s|es|ed|ing)? (?:(?:an?|the|all|any|your|unlimited|infinite|unbounded|max(?:imum)?|uint256|p ?usd|maxpusd|token|wallet) )*(?:approvals?|allowances?)\b(?! (?:(?:is|are) )?(?:required|needed|necessary|missing)\b)/;
// A finite allowance is what the venue asks for. "A finite allowance is not enough" is not a match.
const FINITE_REQUEST_RE =
  /\b(?:use|set|grant|choose|provide|approve|requires?|only|(?:must|should|(?:needs?|has|have) to) be) (?:(?:an?|the|only|p ?usd) )*(?:finite|capped|bounded|limited)\b|\b(?:finite|capped|bounded|limited) (?:p ?usd )?(?:approvals?|allowances?) (?:(?:is|are) )?(?:only|required|needed|instead)\b/;
// The refusal written as a key and a value: 'Unlimited pUSD allowance: "blocked"', or the same key
// with "false". The key must name both the approval and its unlimited size, so "pUSD allowance:
// false" stays a missing approval.
const REFUSED_VALUE_RE =
  /\b(?=unlimited|infinite|unbounded|max|approval|allowance)(?=[^.,:;=!?\n]*(?:approval|allowance))(?=[^.,:;=!?\n]*(?:unlimited|infinite|unbounded|max))(?:(?!requir|need|must)[^.,:;=!?\n])*[:=]["'\\\s]*(?:false|no|none|blocked|prohibited|disallowed|rejected|refused|disabled|denied|unsupported|forbidden|restricted|banned|declined|not ?(?:allowed|permitted|supported))\b/;
const DENIAL_PATTERNS = [
  DENIAL_RE,
  KEY_VALUE_DENIAL_RE,
  APPROVAL_DENIAL_RE,
  NO_NEED_RE,
  WITHOUT_DENIAL_RE,
  APPROVAL_OFF_RE,
  APPROVAL_REFUSED_RE,
  REFUSED_VALUE_RE,
  FINITE_REQUEST_RE,
  SUFFICIENT_RE,
];
// A response with more values than this is not a normal rejection, so it never prompts.
const DENIAL_MAX_VALUES = 1_000;
// A clause that makes the approval a precondition ("cannot place order without unlimited pUSD
// approval") states a requirement, not a refusal, so it is removed before NEGATION_RE runs
// (Codex r4 P1). The match stops at a comma so it never swallows a separate clause. "without"
// must be directly followed by the unlimited or max pUSD approval itself, so "Unlimited pUSD
// approval is not permitted without verification" and "... without a maximum order size" keep
// their refusal (Codex r5 and r6 P1). The phrase must name pUSD with no other word in between,
// so "pUSD approval is not permitted without unlimited USDC approval" stays a refusal (Codex r7 P1).
// "Trading is blocked without max pUSD approval" is the same requirement, so refusal words open a
// clause too.
const REQUIREMENT_CLAUSE_RE =
  /\b(?:blocked|rejected|refused|restricted|disabled|denied|cannot|can ?not|can['\u2019]?t|won['\u2019]?t|will not|unable to|never|(?:isn|aren|wasn|weren|doesn|don|didn|won|can|couldn|shouldn|wouldn|mustn|hasn|haven|hadn)['\u2019]t|(?:do|does|is|are|must|may) not)\b[^,]*?\bwithout (?=(?:an? |the )?(?:unlimited|infinite|unbounded|max(?:imum)?)(?: ?uint256)? ?p ?usd (?:approv\w*|allowance)\b)/g;
// A sentence that negates or refuses the unlimited approval ("Unlimited pUSD approval is not
// permitted", "pUSD allowance cannot be unlimited", "Unlimited pUSD approval isn't required")
// never asks for one (Codex r3 and r4 P1). Contractions come from a closed list of real English
// negatives, so a word like "insufficient" never reads as one (Codex r5 P1). Any "no" or "not"
// counts, except Polymarket's own "not enough balance / allowance" wording.
const NEGATION_RE =
  /\b(?:not(?! (?:enough|sufficient)\b)|no|nor|neither|none|never|without|already|unnecessary|optional|waived|exempt|prohibited|forbidden|disallowed|denied|cannot|(?:isn|aren|wasn|weren|doesn|don|didn|won|can|couldn|shouldn|wouldn|mustn|needn|hasn|haven|hadn)['\u2019]t|isnt|arent|doesnt|dont|wont|cant)\b/;

// A refusal label that ends in a colon ("Order not placed: max pUSD approval required") negates the
// order, not the approval, so it is removed before NEGATION_RE runs. The list is closed and never
// spans approval, allowance or pUSD words, so "max pUSD approval: not needed" keeps its denial.
const ORDER_REFUSAL_LABEL_RE =
  /(^|:)\s*(?:(?:the|your|this) )?(?:orders? (?:(?:was|were|is|has|have|could|can|ca) ?)?(?:not|never|n['\u2019]t) (?:be |been )?(?:placed|submitted|accepted|posted|created|executed|filled|matched)|orders? (?:(?:was|is) )?denied|(?:we )?(?:could|can|ca|did) ?(?:not|n['\u2019]t) (?:place|submit|accept|post|create|execute|fill) (?:(?:the|your|this) )?orders?)\s*:/g;

// Removes each precondition clause, unless the text before "without" already names the unlimited
// approval, as in "Unlimited pUSD approval is not permitted without ...": that is a refusal (Codex r6 P1).
function stripRequirementClauses(sentence: string): string {
  return sentence.replace(REQUIREMENT_CLAUSE_RE, (clause: string, offset: number) => {
    const before = sentence.slice(0, offset + clause.lastIndexOf('without'));
    const namesUnlimited = UNLIMITED_WORD_RE.test(before) || MAX_WORD_RE.test(before);
    return namesUnlimited && APPROVAL_WORD_RE.test(before) ? clause : ' ';
  });
}

// "unbounded" reads as "max" here, so it needs the same closed demand and gets the same cap veto.
function demandsMax(clause: string): boolean {
  const text = clause.includes('unbounded') ? clause.replace(UNBOUNDED_WORD_RE, 'max') : clause;
  if (CAP_RE.test(text)) return false;
  for (let i = 0; i < MAX_DEMAND_PATTERNS.length; i += 1) {
    if (MAX_DEMAND_PATTERNS[i]!.test(text)) return true;
  }
  return false;
}

function namesMaxPusdApproval(sentence: string): boolean {
  if (!PUSD_WORD_RE.test(sentence) || !APPROVAL_WORD_RE.test(sentence)) return false;
  if (OTHER_TOKEN_RE.test(sentence) || sentence.trimEnd().endsWith('?')) return false;
  // Clauses go first: "Cannot place order: trading is blocked without ..." is one requirement, and
  // removing its label first would leave a bare "without" that reads as a refusal.
  const withoutRequirement = stripRequirementClauses(sentence);
  if (NEGATION_RE.test(withoutRequirement.replace(ORDER_REFUSAL_LABEL_RE, '$1 '))) return false;
  if (UNLIMITED_WORD_RE.test(sentence)) return true;
  return !FINITE_AMOUNT_RE.test(sentence) && sentence.split(CLAUSE_SPLIT_RE).some(demandsMax);
}

export interface PolymarketMaxPusdApprovalPrompt {
  code: typeof POLYMARKET_MAX_PUSD_APPROVAL_ERROR_CODE;
  tokenAddress: typeof POLYMARKET_APPROVAL_CONTRACTS.pusd;
  tokenSymbol: 'pUSD';
  chainId: typeof POLYMARKET_APPROVAL_CONTRACTS.chainId;
  spenders: readonly string[];
  requiresExplicitWalletAuthorization: true;
  prompt: string;
}

/** Spenders for a KNOWN order exchange. With no exchange the list is empty: Predictefy only
 *  names a spender it verified from the order itself, never all contracts as a blind default. */
export function polymarketApprovalSpenders(
  exchange?: PolymarketApprovalExchange,
): readonly string[] {
  if (exchange === 'ctf') return [POLYMARKET_APPROVAL_CONTRACTS.ctfExchange];
  if (exchange === 'neg_risk') {
    return [
      POLYMARKET_APPROVAL_CONTRACTS.negRiskExchange,
      POLYMARKET_APPROVAL_CONTRACTS.negRiskAdapter,
    ];
  }
  return [];
}

export function buildPolymarketMaxPusdApprovalPrompt(
  options: { exchange?: PolymarketApprovalExchange } = {},
): PolymarketMaxPusdApprovalPrompt {
  const spenders = polymarketApprovalSpenders(options.exchange);
  const target =
    `Polymarket requires an explicit max-pUSD wallet approval for pUSD ` +
    `(${POLYMARKET_APPROVAL_CONTRACTS.pusd}) on Polygon (chain ${POLYMARKET_APPROVAL_CONTRACTS.chainId})`;
  return {
    code: POLYMARKET_MAX_PUSD_APPROVAL_ERROR_CODE,
    tokenAddress: POLYMARKET_APPROVAL_CONTRACTS.pusd,
    tokenSymbol: 'pUSD',
    chainId: POLYMARKET_APPROVAL_CONTRACTS.chainId,
    spenders,
    requiresExplicitWalletAuthorization: true,
    prompt:
      spenders.length > 0
        ? `${target} for spender(s) ${spenders.join(', ')}. Predictefy never silently broadens ` +
          `finite approvals; whether to grant this approval is the wallet owner's decision.`
        : `${target}, but the order's exchange is unknown, so no spender is verified. Predictefy ` +
          `never silently broadens finite approvals; confirm the spender for this order before ` +
          `authorizing any pUSD allowance in your wallet.`,
  };
}

/** True when an approval amount value explicitly requests an unlimited / max-pUSD allowance. */
export function isPolymarketMaxPusdAmountRequest(value: unknown): boolean {
  if (typeof value === 'bigint') return value >= 2n ** 256n - 1n;
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  return MAX_PUSD_AMOUNT_TOKENS.has(normalized);
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// Fields that name the token an answer is about, compared in lowercase without "_" or "-".
const TOKEN_FIELDS = new Set([
  ...['token', 'tokensymbol', 'tokenname', 'tokenaddress', 'symbol', 'currency'],
  ...['asset', 'assetsymbol', 'assetaddress'],
  ...['collateral', 'collateraltoken', 'collateralsymbol', 'collateraladdress'],
]);
const PUSD_NAMES = new Set(['pusd', POLYMARKET_APPROVAL_CONTRACTS.pusd.toLowerCase()]);

/** Which token the records name: pUSD only, any other token, or none. */
function namedToken(records: readonly Record<string, unknown>[]): 'pusd' | 'other' | 'none' {
  let sawPusd = false;
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    for (const key in rec) {
      if (!Object.hasOwn(rec, key)) continue;
      const value = rec[key];
      if (value === null || value === undefined || value === '') continue;
      const normalizedKey = key.toLowerCase().replace(DASH_UNDERSCORE_RE, '');
      if (!TOKEN_FIELDS.has(normalizedKey)) continue;
      if (typeof value !== 'string' || !PUSD_NAMES.has(value.trim().toLowerCase())) {
        return 'other';
      }
      sawPusd = true;
    }
  }
  return sawPusd ? 'pusd' : 'none';
}

/** A structured approval code. A code that names no token ("max_allowance_required") counts only
 *  when the answer itself names pUSD. */
function hasStructuredCode(field: unknown, pusdNamed: boolean): boolean {
  if (typeof field !== 'string') return false;
  const code = field.trim().toLowerCase();
  return MAX_PUSD_STRUCTURED_CODES.has(code) && (pusdNamed || code.includes('pusd'));
}

/** A max amount in an approval field. A bare "max" follows the same token rule as the codes. */
function hasMaxAmount(field: unknown, pusdNamed: boolean): boolean {
  if (!isPolymarketMaxPusdAmountRequest(field)) return false;
  return pusdNamed || String(field).toLowerCase().includes('pusd');
}

function normalizeText(value: string): string {
  // Repeated spaces collapse, so "no  need" reads like "no need". Newlines stay: they end sentences.
  return value.trim().toLowerCase().replace(DASH_UNDERSCORE_RE, ' ').replace(HORIZONTAL_WS_RE, ' ');
}

function deniesApproval(text: string): boolean {
  for (let i = 0; i < DENIAL_PATTERNS.length; i += 1) {
    if (DENIAL_PATTERNS[i]!.test(text)) return true;
  }
  return false;
}

/** True when any value in the response, at any depth, denies the approval. A one-word or boolean
 *  value is read together with its key, so `approvalRequired: false` counts and `retry: "no"` does
 *  not. A response too large to read in full also counts, so it never prompts. */
function responseDeniesApproval(payload: unknown): boolean {
  const pendingKeys: string[] = [''];
  const pendingValues: unknown[] = [payload];
  for (let read = 0; pendingValues.length > 0; read += 1) {
    if (read >= DENIAL_MAX_VALUES) return true;
    const key = pendingKeys.pop()!;
    const value = pendingValues.pop();
    if (Array.isArray(value)) {
      if (value.length > DENIAL_MAX_VALUES) return true;
      for (let i = 0; i < value.length; i += 1) {
        pendingKeys.push(key);
        pendingValues.push(value[i]);
      }
    } else if (value !== null && typeof value === 'object') {
      for (const k in value) {
        if (!Object.hasOwn(value, k)) continue;
        pendingKeys.push(k);
        pendingValues.push(Reflect.get(value, k));
      }
    } else if (typeof value === 'string') {
      const trimmed = value.trim();
      if (WHITESPACE_RE.test(trimmed)) {
        if (
          deniesApproval(
            trimmed.toLowerCase().replace(DASH_UNDERSCORE_RE, ' ').replace(HORIZONTAL_WS_RE, ' '),
          )
        ) {
          return true;
        }
      } else if (deniesApproval(normalizeText(`${key}: ${value}`))) {
        return true;
      }
    } else if (typeof value === 'boolean' || typeof value === 'number') {
      if (deniesApproval(normalizeText(`${key}: ${String(value)}`))) return true;
    }
  }
  return false;
}

function matchesMaxPusdText(value: unknown, pusdNamed: boolean): boolean {
  if (typeof value !== 'string') return false;
  if (hasStructuredCode(value, pusdNamed)) return true;
  const text = normalizeText(value);
  return !deniesApproval(text) && text.split(SENTENCE_SPLIT_RE).some(namesMaxPusdApproval);
}

function matchesMaxPusdRecord(record: Record<string, unknown>, pusdNamed: boolean): boolean {
  // Generic code fields must carry an approval code; a bare "max_pusd" there may be a size cap.
  if (
    hasStructuredCode(record.code, pusdNamed) ||
    hasStructuredCode(record.errorCode, pusdNamed) ||
    hasStructuredCode(record.error_code, pusdNamed) ||
    hasStructuredCode(record.requirement, pusdNamed)
  ) {
    return true;
  }
  // Fields that are themselves about approval or allowance may also hold a bare max amount.
  if (
    hasStructuredCode(record.approvalRequirement, pusdNamed) ||
    hasMaxAmount(record.approvalRequirement, pusdNamed) ||
    hasStructuredCode(record.approval_requirement, pusdNamed) ||
    hasMaxAmount(record.approval_requirement, pusdNamed) ||
    hasStructuredCode(record.allowanceMode, pusdNamed) ||
    hasMaxAmount(record.allowanceMode, pusdNamed) ||
    hasStructuredCode(record.allowance_mode, pusdNamed) ||
    hasMaxAmount(record.allowance_mode, pusdNamed) ||
    hasStructuredCode(record.approvalMode, pusdNamed) ||
    hasMaxAmount(record.approvalMode, pusdNamed) ||
    hasStructuredCode(record.approval_mode, pusdNamed) ||
    hasMaxAmount(record.approval_mode, pusdNamed) ||
    hasStructuredCode(record.requiredAllowance, pusdNamed) ||
    hasMaxAmount(record.requiredAllowance, pusdNamed) ||
    hasStructuredCode(record.required_allowance, pusdNamed) ||
    hasMaxAmount(record.required_allowance, pusdNamed)
  ) {
    return true;
  }
  return (
    matchesMaxPusdText(record.errorMsg, pusdNamed) ||
    matchesMaxPusdText(record.error_msg, pusdNamed) ||
    matchesMaxPusdText(record.error_message, pusdNamed) ||
    matchesMaxPusdText(record.error, pusdNamed) ||
    matchesMaxPusdText(record.message, pusdNamed) ||
    matchesMaxPusdText(record.detail, pusdNamed) ||
    matchesMaxPusdText(record.reason, pusdNamed)
  );
}

/**
 * Inspect a Polymarket order rejection or API payload for a max-pUSD approval requirement.
 * Returns an explicit wallet-authorization prompt when detected, or null for ordinary rejections
 * (including standard "not enough balance / allowance" responses). Never throws on malformed input.
 */
export function detectPolymarketMaxPusdApprovalRequirement(
  payload: unknown,
  options: { exchange?: PolymarketApprovalExchange } = {},
): PolymarketMaxPusdApprovalPrompt | null {
  if (matchesMaxPusdText(payload, false)) {
    return buildPolymarketMaxPusdApprovalPrompt(options);
  }
  const root = asPlainRecord(payload);
  if (!root) return null;
  const records: Record<string, unknown>[] = [root];
  const dataRec = asPlainRecord(root.data);
  if (dataRec) records.push(dataRec);
  const errRec = asPlainRecord(root.error);
  if (errRec) records.push(errRec);
  // An answer about another token (for example USDC) never asks for a pUSD approval.
  const token = namedToken(records);
  if (token === 'other') return null;
  const pusdNamed = token === 'pusd';
  let matched = false;
  for (let i = 0; i < records.length; i += 1) {
    if (matchesMaxPusdRecord(records[i]!, pusdNamed)) {
      matched = true;
      break;
    }
  }
  if (!matched) return null;
  // An explicit denial anywhere in the response vetoes structured and text matches alike.
  return responseDeniesApproval(root) ? null : buildPolymarketMaxPusdApprovalPrompt(options);
}

export interface PolymarketMaxPusdApprovalRequiredErrorInit extends PredictefyErrorInit {
  /** Prompt built from the order's own exchange, so its spenders are verified. */
  prompt: PolymarketMaxPusdApprovalPrompt;
}

/** A direct Polymarket order needs an explicit max-pUSD wallet approval. Only raised on order
 *  submission, where the signed order's exchange verifies the spender(s) it names. */
export class PolymarketMaxPusdApprovalRequiredError extends WalletApprovalRequiredError {
  constructor(init: PolymarketMaxPusdApprovalRequiredErrorInit) {
    const { prompt, ...rest } = init;
    super({ ...rest, message: rest.message || prompt.prompt, approval: prompt });
  }
}

// ---------------------------------------------------------------------------------------------
// Conditional-token (ERC-1155) SELL approval (Polymarket NEX Day-1). A SELL spends outcome
// tokens, so the maker must call setApprovalForAll(operator, true) on Conditional Tokens first.
// Mirrors packages/venues/src/polymarket/ctf-approval.ts; the generic parts live in
// ./erc1155-approval.ts. Predictefy only detects and prompts: it never submits that approval.
// ---------------------------------------------------------------------------------------------

/** Conditional Tokens on Polygon, verified in docs/venue-capabilities.md. */
export const POLYMARKET_CONDITIONAL_TOKENS = '0x4D97DCd97eC945f40cF65F87097ACe5EA0476045' as const;
export const POLYMARKET_CTF_APPROVAL_ERROR_CODE = 'POLYMARKET_CTF_APPROVAL_REQUIRED' as const;

export interface PolymarketCtfApprovalPrompt {
  code: typeof POLYMARKET_CTF_APPROVAL_ERROR_CODE;
  tokenAddress: typeof POLYMARKET_CONDITIONAL_TOKENS;
  tokenSymbol: 'CTF';
  tokenStandard: 'ERC-1155';
  chainId: typeof POLYMARKET_APPROVAL_CONTRACTS.chainId;
  approvalMethod: 'setApprovalForAll';
  /** Operators that need `setApprovalForAll(operator, true)`, verified from the order's exchange. */
  spenders: readonly string[];
  requiresExplicitWalletAuthorization: true;
  prompt: string;
}

export type PolymarketSellCtfApprovalReadiness =
  | { status: 'not_applicable'; side: 'BUY' }
  | { status: 'approved'; side: 'SELL'; spenders: readonly string[] }
  | {
      status: 'approval_required';
      side: 'SELL';
      missingSpenders: readonly string[];
      prompt: PolymarketCtfApprovalPrompt;
    }
  | { status: 'invalid_input'; reason: 'side' | 'exchange' | 'owner' };

/** The SELL operators are the same verified set as the pUSD spenders (docs/venue-capabilities.md). */
export function buildPolymarketCtfApprovalPrompt(
  options: { exchange?: PolymarketApprovalExchange } = {},
): PolymarketCtfApprovalPrompt {
  const spenders = polymarketApprovalSpenders(options.exchange);
  const target =
    `Polymarket SELL orders need an explicit conditional-token (ERC-1155) approval: ` +
    `setApprovalForAll(operator, true) on Conditional Tokens (${POLYMARKET_CONDITIONAL_TOKENS}) ` +
    `on Polygon (chain ${POLYMARKET_APPROVAL_CONTRACTS.chainId})`;
  const safety =
    'Predictefy never submits setApprovalForAll for you and never silently broadens wallet ' +
    'approvals;';
  return {
    code: POLYMARKET_CTF_APPROVAL_ERROR_CODE,
    tokenAddress: POLYMARKET_CONDITIONAL_TOKENS,
    tokenSymbol: 'CTF',
    tokenStandard: 'ERC-1155',
    chainId: POLYMARKET_APPROVAL_CONTRACTS.chainId,
    approvalMethod: 'setApprovalForAll',
    spenders,
    requiresExplicitWalletAuthorization: true,
    prompt:
      spenders.length > 0
        ? `${target} for operator(s) ${spenders.join(', ')}. ${safety} authorize it directly ` +
          `in your wallet before retrying the SELL order.`
        : `${target}, but the order's exchange is unknown, so no operator is verified. ${safety} ` +
          `confirm the operator for this order before authorizing any approval in your wallet.`,
  };
}

/** Prompt for a SELL rejection that names a missing conditional-token approval; null for a BUY,
 *  an unknown side, or any other rejection. Never throws on malformed input. */
export function detectPolymarketCtfApprovalRequirement(
  payload: unknown,
  options: { side?: unknown; exchange?: PolymarketApprovalExchange } = {},
): PolymarketCtfApprovalPrompt | null {
  if (normalizeErc1155OrderSide(options.side) !== 'SELL') return null;
  return namesErc1155ApprovalGap(payload, [POLYMARKET_CTF_APPROVAL_ERROR_CODE])
    ? buildPolymarketCtfApprovalPrompt({ exchange: options.exchange })
    : null;
}

/** Pure SELL readiness: every verified operator must be explicitly `true` in `approvals`. */
export function evaluatePolymarketSellCtfApproval(input: {
  side: unknown;
  exchange: unknown;
  approvals: unknown;
}): PolymarketSellCtfApprovalReadiness {
  const side = normalizeErc1155OrderSide(input.side);
  if (side === null) return { status: 'invalid_input', reason: 'side' };
  if (side === 'BUY') return { status: 'not_applicable', side };
  if (input.exchange !== 'ctf' && input.exchange !== 'neg_risk') {
    return { status: 'invalid_input', reason: 'exchange' };
  }
  const spenders = polymarketApprovalSpenders(input.exchange);
  const missingSpenders = missingErc1155Operators(spenders, input.approvals);
  if (missingSpenders.length === 0) return { status: 'approved', side, spenders };
  const prompt = buildPolymarketCtfApprovalPrompt({ exchange: input.exchange });
  return { status: 'approval_required', side, missingSpenders, prompt };
}

/** Reads SELL readiness through the caller's read-only `eth_call`; it never sends a transaction.
 *  A failing or undecodable read counts as not approved. BUY orders make no reads. */
export async function readPolymarketSellCtfApproval(input: {
  side: unknown;
  exchange: unknown;
  owner: unknown;
  ethCall: (tx: { to: string; data: string }) => Promise<unknown>;
}): Promise<PolymarketSellCtfApprovalReadiness> {
  const preflight = evaluatePolymarketSellCtfApproval({ ...input, approvals: {} });
  if (preflight.status !== 'approval_required') return preflight;
  if (!isEvmAddress(input.owner)) return { status: 'invalid_input', reason: 'owner' };
  const operators = polymarketApprovalSpenders(input.exchange as PolymarketApprovalExchange);
  const approvals = await readErc1155OperatorApprovals(
    POLYMARKET_CONDITIONAL_TOKENS,
    input.owner,
    operators,
    input.ethCall,
  );
  return evaluatePolymarketSellCtfApproval({ ...input, approvals });
}

export interface PolymarketCtfApprovalRequiredErrorInit extends PredictefyErrorInit {
  /** Prompt built from the order's own exchange, so its operators are verified. */
  prompt: PolymarketCtfApprovalPrompt;
}

/** A direct Polymarket SELL needs an explicit conditional-token operator approval first. */
export class PolymarketCtfApprovalRequiredError extends WalletApprovalRequiredError {
  constructor(init: PolymarketCtfApprovalRequiredErrorInit) {
    const { prompt, ...rest } = init;
    super({ ...rest, message: rest.message || prompt.prompt, approval: prompt });
  }
}

/** Marks a CLOB call as an order submission, the only path that classifies approval text. The
 *  side decides whether a conditional-token (SELL) approval can apply. */
interface OrderSubmitContext {
  exchange: PolymarketApprovalExchange;
  side: unknown;
}

// Every field a CLOB answer may use for the placed order's identifier (matches execution).
const PLACEMENT_ID_FIELDS = ['orderID', 'orderId', 'order_id', 'orderHash', 'order_hash', 'id'];

function hasPlacementId(record: Record<string, unknown>): boolean {
  return PLACEMENT_ID_FIELDS.some((field) => {
    const id = record[field];
    return (
      (typeof id === 'string' && id.trim() !== '') ||
      (typeof id === 'number' && Number.isFinite(id))
    );
  });
}

// Envelopes a CLOB answer (or a proxy) may wrap the order in, read up to this depth. Error
// envelopes count because an error object can still echo a placed order (Codex r4 P1).
const PLACEMENT_NESTED_FIELDS = ['data', 'payload', 'order', 'result', 'error', 'errors', 'detail'];
// Objects and arrays each count as one level, so four envelopes that each hold an array still fit.
const PLACEMENT_MAX_DEPTH = 8;
const PLACEMENT_MAX_NODES = 1_000;

interface PlacementNode {
  value: unknown;
  depth: number;
  /** An enclosing envelope says `success: false`. */
  refused: boolean;
}

/** The body and every value inside its envelopes and arrays, or null when the body is too deep or
 *  too large to read in full (the caller then fails closed). */
function placementNodes(body: unknown): PlacementNode[] | null {
  const nodes: PlacementNode[] = [{ value: body, depth: 0, refused: false }];
  // The loop also visits the nodes it appends.
  for (let i = 0; i < nodes.length; i += 1) {
    const { value, depth, refused } = nodes[i]!;
    const scope = asRecord(value);
    if (scope) {
      let childCount = 0;
      for (let f = 0; f < PLACEMENT_NESTED_FIELDS.length; f += 1) {
        const child = scope[PLACEMENT_NESTED_FIELDS[f]!];
        if (child !== null && child !== undefined) childCount += 1;
      }
      if (childCount === 0) continue;
      if (depth >= PLACEMENT_MAX_DEPTH || nodes.length + childCount > PLACEMENT_MAX_NODES) {
        return null;
      }
      const childRefused = refused || scope.success === false;
      for (let f = 0; f < PLACEMENT_NESTED_FIELDS.length; f += 1) {
        const child = scope[PLACEMENT_NESTED_FIELDS[f]!];
        if (child !== null && child !== undefined) {
          nodes.push({ value: child, depth: depth + 1, refused: childRefused });
        }
      }
    } else if (Array.isArray(value)) {
      let childCount = 0;
      for (let j = 0; j < value.length; j += 1) {
        if (value[j] !== null && value[j] !== undefined) childCount += 1;
      }
      if (childCount === 0) continue;
      if (depth >= PLACEMENT_MAX_DEPTH || nodes.length + childCount > PLACEMENT_MAX_NODES) {
        return null;
      }
      for (let j = 0; j < value.length; j += 1) {
        const child = value[j];
        if (child !== null && child !== undefined) {
          nodes.push({ value: child, depth: depth + 1, refused });
        }
      }
    }
  }
  return nodes;
}

/** True when a scope claims the order exists: `success: true`, or an order id that no
 *  `success: false` refuses (a refusal often echoes the id it refused). */
function claimsOrderPlaced(scope: Record<string, unknown>, refused: boolean): boolean {
  if (scope.success === true) return true;
  return !refused && scope.success !== false && hasPlacementId(scope);
}

// Placement evidence in a body that is not valid JSON (for example a truncated response). The id
// value needs no closing quote, so a body cut off inside `"orderID":"0xabc` still counts, and a
// numeric id such as `"orderID":123` counts too (Codex r4 P1). Spaces before the value never hide
// it, and a body cut off before the value counts because the value is unknown (Codex R2 on 1245).
const RAW_PLACEMENT_EVIDENCE_RE =
  /"success"\s*:\s*"?\s*(?:t|1|$)|"(?:orderID|orderId|order_id|orderHash|order_hash|id)"\s*:\s*(?:"\s*(?:[^"\s]|$)|-?\d|$)/;

// Codex r1 P1 #3: a refusal can still carry proof the order was placed or traded (`success: false`
// next to `status: "matched"`, an echoed id, tx hashes or a filled amount). That proof always wins
// over `success: false`: a caller told "approve, then retry the SELL" could sell twice.
// "unmatched" is absent because an ordinary refusal of an order that found no match reports it.
const PLACED_STATUSES = new Set([
  ...['matched', 'live', 'placed', 'filled', 'partially_filled', 'delayed', 'mined', 'confirmed'],
  ...['open', 'executed', 'accepted', 'submitted', 'pending', 'resting', 'settled', 'success'],
]);
// The strict guard trusts only these statuses; any other one may mean a placed order.
const REFUSED_STATUSES = new Set(['', 'rejected', 'failed', 'error', 'invalid']);
const STATUS_FIELDS = [
  'status',
  'state',
  'orderStatus',
  'order_status',
  'orderState',
  'order_state',
  'executionStatus',
  'execution_status',
  'fillStatus',
  'fill_status',
];
// Fields that hold the venue's own wording. Ids and statuses have their own checks.
const MESSAGE_FIELDS = [
  ...['message', 'msg', 'errorMsg', 'error_msg', 'errorMessage', 'error_message'],
  ...['reason', 'description'],
];
// Words, ids and hashes in free text that may report a placed, resting or traded order. A negated
// word ("not filled") counts too, because the order may still rest. The quoted JSON key "success"
// is excluded, and so is the all-"f" value, which is uint256.max and not a hash.
const PLACED_TEXT_RE =
  /\b(?:\w*matched|\w*filled|fills?|\w*executed|execution|placed|live|open(?:ed)?|resting|delayed|pending|accepted|submitted|traded|settled|mined|confirmed|posted|booked|queued|created|added to|active order|order ?book|on the book|(?<!")success(?:ful(?:ly)?)?|(?:order|trade|fill|tx|transactions?) ?(?:ids?|hash(?:es)?)|(?:taking|making) ?amount)\b|\b0x(?!f{64}\b)[0-9a-f]{64}\b/;
const TX_HASH_FIELDS = [
  'transactionsHashes',
  'transactionHashes',
  'transactions_hashes',
  'transaction_hashes',
  'transactionHash',
  'transaction_hash',
];
const FILL_AMOUNT_FIELDS = [
  'takingAmount',
  'makingAmount',
  'taking_amount',
  'making_amount',
  'sizeMatched',
  'size_matched',
];
// The same evidence in a body that is not valid JSON. A value cut off mid-string still counts.
const RAW_FILL_EVIDENCE_RE =
  /"status"\s*:\s*"\s*(?:matched|live|placed|filled|partially[ _-]?filled|delayed|unmatched|mined|confirmed|open)\b|"(?:transactions?_?hash(?:es)?|transactionsHashes)"\s*:\s*(?:\[\s*)?"\s*[^"\s]|"(?:taking_?amount|making_?amount|size_?matched)"\s*:\s*"?\s*[+-]?[0.]*[1-9]/i;

// Every status key in raw text, quoted or not: `"status":`, `\"orderStatus\":`, `status: `. A
// quoted key cut off before its colon counts too.
const RAW_STATUS_KEY_RE = /(?:status|state)(?:\s*(["'\\]*)\s*[:=]\s*|["'\\]+\s*$)/gi;
const RAW_PLAIN_REFUSED_STATUS_RE =
  /^(?:null|rejected|failed|error|invalid|4\d\d)\.?(?=["'\\,;}\]\s]|$)/i;

/** The full value of a quoted string at the start of `text`, or null when it is not a string or
 *  has no closing quote. An escaped opening quote (JSON inside JSON) closes on the same mark. */
function readRawString(text: string): string | null {
  const open = LEADING_QUOTE_RE.exec(text)?.[0];
  if (!open) return null;
  if (open.length > 1) {
    const end = text.indexOf(open, open.length);
    return end < 0 ? null : text.slice(open.length, end);
  }
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === open) return text.slice(1, i);
  }
  return null;
}

/** True when raw text holds a status that is not a complete, known refusal. A value that is cut
 *  off, blank, unknown or not a string leaves the order state unknown, so it counts (Codex R2 on
 *  1245). Unquoted keys (`status: rejected`) are prose, so they are read only when `prose` is set. */
function hasUnrefusedRawStatus(text: string, prose: boolean): boolean {
  for (const match of text.matchAll(RAW_STATUS_KEY_RE)) {
    const rest = text.slice(match.index + match[0].length);
    const quotedKey = match[1] !== '';
    if (!quotedKey && !prose) continue;
    if (!quotedKey && !LEADING_QUOTE_RE.test(rest)) {
      if (!RAW_PLAIN_REFUSED_STATUS_RE.test(rest)) return true;
      continue;
    }
    const status = readRawString(rest)?.trim().toLowerCase();
    if (!status || !REFUSED_STATUSES.has(status)) return true;
  }
  return false;
}

function hasTxHash(value: unknown): boolean {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (typeof item === 'string' && item.trim() !== '') return true;
    }
    return false;
  }
  return typeof value === 'string' && value.trim() !== '';
}

/** Non-zero amount. A non-numeric, non-blank string also counts, so odd shapes fail closed. */
function nonZeroAmount(value: unknown): boolean {
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !ZERO_AMOUNT_RE.test(trimmed);
}

/** Placement or fill evidence in free text or an unreadable body. A proxy's HTML page is checked
 *  for wording only when strict, and an unrecognized status counts only when strict. */
function textShowsPlacement(value: unknown, strict: boolean): boolean {
  if (typeof value !== 'string') return false;
  if (RAW_PLACEMENT_EVIDENCE_RE.test(value) || RAW_FILL_EVIDENCE_RE.test(value)) return true;
  if (strict && hasUnrefusedRawStatus(value, true)) return true;
  if (!strict && value.trimStart().startsWith('<')) return false;
  return PLACED_TEXT_RE.test(value.toLowerCase().replace(DASH_UNDERSCORE_RE, ' '));
}

/** No status, a known refusal, or an echoed HTTP 4xx code. */
function isRefusedStatus(value: unknown): boolean {
  if (typeof value === 'number') return value >= 400 && value < 500;
  if (typeof value !== 'string') return value === null || value === undefined;
  return REFUSED_STATUSES.has(value.trim().toLowerCase());
}

function scopeShowsPlacementOrFill(scope: Record<string, unknown>, strict: boolean): boolean {
  for (let i = 0; i < TX_HASH_FIELDS.length; i += 1) {
    if (hasTxHash(scope[TX_HASH_FIELDS[i]!])) return true;
  }
  for (let i = 0; i < FILL_AMOUNT_FIELDS.length; i += 1) {
    if (nonZeroAmount(scope[FILL_AMOUNT_FIELDS[i]!])) return true;
  }
  if (strict) {
    if (hasPlacementId(scope)) return true;
    for (let i = 0; i < STATUS_FIELDS.length; i += 1) {
      if (!isRefusedStatus(scope[STATUS_FIELDS[i]!])) return true;
    }
    for (const key in scope) {
      if (Object.hasOwn(scope, key) && textShowsPlacement(scope[key], true)) return true;
    }
    return false;
  }
  for (let i = 0; i < MESSAGE_FIELDS.length; i += 1) {
    if (textShowsPlacement(scope[MESSAGE_FIELDS[i]!], false)) return true;
  }
  for (let i = 0; i < STATUS_FIELDS.length; i += 1) {
    const status = scope[STATUS_FIELDS[i]!];
    if (
      typeof status === 'string' &&
      PLACED_STATUSES.has(status.trim().toLowerCase().replace(SPACE_DASH_RE, '_'))
    ) {
      return true;
    }
  }
  return false;
}

/** True when an order-submit answer claims a placed order, or when any envelope or array level
 *  (even one marked `success: false`) carries a placed status, transaction hashes, a non-zero
 *  filled amount or placement wording. `strict` is for answers that invite another POST (an
 *  approval prompt, HTTP 425): there an echoed order id or an unrecognized status also counts.
 *  A body too deep or too large to read in full counts too, and so does an unreadable JSON body
 *  whose status is not a known refusal. */
function showsPlacementOrFill(body: unknown, strict: boolean): boolean {
  // A string body is unparsed text. A proxy's HTML page may embed unrelated JSON, so it is skipped.
  if (typeof body === 'string' && !body.trimStart().startsWith('<')) {
    if (hasUnrefusedRawStatus(body, false)) return true;
  }
  const nodes = placementNodes(body);
  if (!nodes) return true;
  return nodes.some(({ value, refused }) => {
    const scope = asRecord(value);
    if (!scope) return textShowsPlacement(value, strict);
    return claimsOrderPlaced(scope, refused) || scopeShowsPlacementOrFill(scope, strict);
  });
}

const HTTP_TOO_EARLY = 425;
// Static text on purpose: the upstream 425 body is never echoed (see errors.ts no-echo rule).
const POLYMARKET_TOO_EARLY_MESSAGE =
  'Polymarket CLOB returned HTTP 425 Too Early: matching is paused or close-only ' +
  '(maintenance window). Retry after the window.';

function tooEarlyError(placed: boolean): NetworkError {
  return new NetworkError({
    status: HTTP_TOO_EARLY,
    code: 'VENUE_HTTP_ERROR',
    message: POLYMARKET_TOO_EARLY_MESSAGE,
    retryable: !placed,
    exchange: 'polymarket',
  });
}

// An order-submit error answer that ALSO shows placement evidence. The order may be live, so
// outcomeUnknown() turns it into a reconciliation-required error with the client order id.
const placementEvidenceErrors = new WeakSet<NetworkError>();

function maxPusdApprovalError(
  status: number,
  prompt: PolymarketMaxPusdApprovalPrompt,
): PolymarketMaxPusdApprovalRequiredError {
  return new PolymarketMaxPusdApprovalRequiredError({
    status,
    code: prompt.code,
    message: prompt.prompt,
    retryable: false,
    exchange: 'polymarket',
    prompt,
  });
}

/** The wallet-approval error an order-submit rejection asks for, or null. A BUY can only need
 *  the max-pUSD approval; a SELL can also need the conditional-token operator approval. */
function orderApprovalError(
  status: number,
  body: unknown,
  context: OrderSubmitContext,
): WalletApprovalRequiredError | null {
  const maxPusd = detectPolymarketMaxPusdApprovalRequirement(body, context);
  if (maxPusd) return maxPusdApprovalError(status, maxPusd);
  const prompt = detectPolymarketCtfApprovalRequirement(body, context);
  if (!prompt) return null;
  return new PolymarketCtfApprovalRequiredError({
    status,
    code: prompt.code,
    message: prompt.prompt,
    retryable: false,
    exchange: 'polymarket',
    prompt,
  });
}

function outcomeUnknown(
  error: unknown,
  executionId: string,
  clientOrderId: string,
): DirectExecutionOutcomeUnknownError | null {
  const ambiguous =
    (error instanceof NetworkError && error.status === 0 && !definitiveOutcomeErrors.has(error)) ||
    (error instanceof NetworkError && placementEvidenceErrors.has(error)) ||
    (error instanceof PredictefyError && error.status >= 500);
  if (!ambiguous) return null;
  const cause = error instanceof Error ? error.message : String(error);
  return new DirectExecutionOutcomeUnknownError({
    status: 0,
    code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
    message:
      `Polymarket did not confirm the outcome of this order (${cause}). It may already have ` +
      `reached the venue, so this call must not be retried blindly — reconcile open orders and ` +
      `fill history for client order id ${clientOrderId} first.`,
    retryable: false,
    exchange: 'polymarket',
    executionId,
    clientOrderId,
  });
}

function positiveCatalogId(value: unknown): string | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !UINT_RE.test(text)) return null;
  const parsed = BigInt(text);
  return parsed > 0n ? parsed.toString() : null;
}

function positiveTokenId(value: unknown): string | null {
  if (typeof value !== 'string' || !UINT_RE.test(value)) return null;
  const parsed = BigInt(value);
  return parsed > 0n && parsed < UINT256_LIMIT ? parsed.toString() : null;
}

function parsePolymarketMarketTokenMapping(value: unknown): PolymarketMarketTokenMapping | null {
  const mapping = asRecord(value);
  const marketId = positiveCatalogId(mapping?.marketId);
  const conditionId = mapping?.conditionId;
  const yesTokenId = positiveTokenId(mapping?.yesTokenId);
  const noTokenId = positiveTokenId(mapping?.noTokenId);
  const negRisk = mapping?.negRisk;
  if (
    !marketId ||
    typeof conditionId !== 'string' ||
    !BYTES32_RE.test(conditionId) ||
    !yesTokenId ||
    !noTokenId ||
    yesTokenId === noTokenId ||
    typeof negRisk !== 'boolean'
  ) {
    return null;
  }
  return Object.freeze({
    marketId,
    conditionId: conditionId.toLowerCase(),
    yesTokenId,
    noTokenId,
    negRisk,
  });
}

function unsupportedProtocol(): NotSupportedError {
  return new NotSupportedError({
    status: 501,
    code: 'NOT_SUPPORTED',
    retryable: false,
    exchange: 'polymarket',
    message:
      'Polymarket Protocol V2 and unverified protocol markets do not support execution in this release',
  });
}

function parseGammaMarketTokenMapping(value: unknown): PolymarketMarketTokenMapping | null {
  const market = asRecord(value);
  const identity = selectPolymarketIdentity(market ?? {});
  if (market?.version !== undefined && market.version !== 'v1') throw unsupportedProtocol();
  if (market?.version === undefined && market?.positionIds !== undefined)
    throw unsupportedProtocol();
  if (!identity.ok) return null;
  const marketId = positiveCatalogId(market?.id);
  const conditionId = market?.conditionId;
  const negRisk = market?.negRisk;
  const labels = identity.labels.map((label) => label.toLowerCase());
  const yesIndex = labels.indexOf('yes');
  const noIndex = labels.indexOf('no');
  if (yesIndex < 0 || noIndex < 0 || labels.length !== 2) return null;
  return parsePolymarketMarketTokenMapping({
    marketId,
    conditionId,
    negRisk,
    yesTokenId: identity.ids[yesIndex],
    noTokenId: identity.ids[noIndex],
  });
}

async function resolvePolymarketMarketTokenMapping(
  source: PolymarketMarketTokenMapping | PolymarketMarketTokenMappingResolver | undefined,
  marketId: string,
): Promise<PolymarketMarketTokenMapping> {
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
  const mapping = parsePolymarketMarketTokenMapping(raw);
  if (!mapping) throw invalidServerOrder('has an invalid verified market mapping');
  if (mapping.marketId !== marketId) {
    throw invalidServerOrder('verified market mapping does not match order marketId');
  }
  return mapping;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value) throw invalidServerOrder(`has invalid ${field}`);
  return value;
}

function requiredUint(value: unknown, field: string): string {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !UINT_RE.test(text)) {
    throw invalidServerOrder(`has invalid ${field}`);
  }
  return text;
}

function requiredAddress(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isAddress(value)) {
    throw invalidServerOrder(`has invalid ${field}`);
  }
  return value;
}

function requiredBytes32(value: unknown, field: string): string {
  if (typeof value !== 'string' || !BYTES32_RE.test(value)) {
    throw invalidServerOrder(`has invalid ${field}`);
  }
  return value;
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

function invalidHostedBuildField(key: PropertyKey): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message: `Polymarket createOrder field '${String(key)}' is not allowed; value [redacted] was not forwarded`,
    retryable: false,
    exchange: 'polymarket',
  });
}

/** Copy only documented plain-order fields across the hosted Predictefy boundary. */
function polymarketHostedBuildRequest(
  params: PolymarketDirectCreateOrderParams,
): ExecClobBuildOrderParams {
  const unexpected = Reflect.ownKeys(params).find((key) => !POLYMARKET_BUILD_KEYS.has(String(key)));
  if (unexpected !== undefined) throw invalidHostedBuildField(unexpected);
  return {
    venue: 'polymarket',
    ...(params.idempotencyKey === undefined ? {} : { idempotencyKey: params.idempotencyKey }),
    ...(params.intent === undefined ? {} : { intent: params.intent }),
    ...(params.asset === undefined ? {} : { asset: params.asset }),
    ...(params.outcome === undefined ? {} : { outcome: params.outcome }),
    ...(params.outcomeSide === undefined ? {} : { outcomeSide: params.outcomeSide }),
    isBuy: params.isBuy,
    price: params.price,
    size: params.size,
    owner: params.owner,
    ...(params.funder === undefined ? {} : { funder: params.funder }),
    ...(params.signatureType === undefined ? {} : { signatureType: params.signatureType }),
    ...(params.expiresAt === undefined ? {} : { expiresAt: params.expiresAt }),
    ...(params.metadata === undefined ? {} : { metadata: params.metadata }),
    ...(params.builder === undefined ? {} : { builder: params.builder }),
    ...(params.postOnly === undefined ? {} : { postOnly: params.postOnly }),
  };
}

/** Placed-volume instrument reference: the pinned token, else the market/outcome id. */
function polymarketInstrumentId(params: PolymarketDirectCreateOrderParams): string | null {
  const value = params.asset ?? params.outcome;
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function intentNumber(value: unknown, field: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed))
    throw invalidServerOrder(`does not match original order intent for ${field}`);
  return parsed;
}

function intentDecimal(value: unknown, field: string): IntentDecimal {
  const parsed = parseIntentDecimal(value);
  if (parsed) return parsed;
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

function intentExpiration(value: unknown): string {
  const parsed = intentNumber(value, 'expiration');
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw invalidServerOrder('does not match original order intent for expiration');
  }
  return String(parsed);
}

function decimalPlaces(value: number): number {
  if (Number.isInteger(value)) return 0;
  const parts = value.toString().split('.');
  return parts.length <= 1 ? 0 : parts[1]!.length;
}

function roundNormal(value: number, decimals: number): number {
  if (decimalPlaces(value) <= decimals) return value;
  return Math.round((value + Number.EPSILON) * 10 ** decimals) / 10 ** decimals;
}

function roundDown(value: number, decimals: number): number {
  if (decimalPlaces(value) <= decimals) return value;
  return Math.floor(value * 10 ** decimals) / 10 ** decimals;
}

function roundUp(value: number, decimals: number): number {
  if (decimalPlaces(value) <= decimals) return value;
  return Math.ceil(value * 10 ** decimals) / 10 ** decimals;
}

function roundedNumberIntentAmounts(
  isBuy: boolean,
  size: number,
  price: number,
  config: (typeof POLYMARKET_ROUNDING_CONFIGS)[number],
): { makerAmount: string; takerAmount: string } | null {
  const rawPrice = roundNormal(price, config.price);
  const rawShares = roundDown(size, config.size);
  let rawUsd = rawShares * rawPrice;
  if (decimalPlaces(rawUsd) > config.amount) {
    rawUsd = roundUp(rawUsd, config.amount + 4);
    if (decimalPlaces(rawUsd) > config.amount) rawUsd = roundDown(rawUsd, config.amount);
  }
  if (rawShares <= 0 || rawUsd <= 0) return null;
  try {
    const shares = parseUnits(rawShares.toString(), POLYMARKET_COLLATERAL_DECIMALS).toString();
    const usd = parseUnits(rawUsd.toString(), POLYMARKET_COLLATERAL_DECIMALS).toString();
    return isBuy
      ? { makerAmount: usd, takerAmount: shares }
      : { makerAmount: shares, takerAmount: usd };
  } catch {
    return null;
  }
}

function decimalUnitPlaces(value: bigint): number {
  let places = 18;
  let normalized = value;
  while (places > 0 && normalized % 10n === 0n) {
    normalized /= 10n;
    places -= 1;
  }
  return places;
}

function decimalQuantum(decimals: number): bigint {
  return pow10BigInt(18 - decimals);
}

function roundDecimalNormal(value: bigint, decimals: number): bigint {
  const quantum = decimalQuantum(decimals);
  return ((value + quantum / 2n) / quantum) * quantum;
}

function roundDecimalDown(value: bigint, decimals: number): bigint {
  const quantum = decimalQuantum(decimals);
  return (value / quantum) * quantum;
}

function roundDecimalUp(value: bigint, decimals: number): bigint {
  const quantum = decimalQuantum(decimals);
  return ((value + quantum - 1n) / quantum) * quantum;
}

function roundedLosslessIntentAmounts(
  isBuy: boolean,
  size: IntentDecimal,
  price: IntentDecimal,
  config: (typeof POLYMARKET_ROUNDING_CONFIGS)[number],
): { makerAmount: string; takerAmount: string } | null {
  if (size.units === null || price.units === null) return null;
  const rawPrice = roundDecimalNormal(price.units, config.price);
  const rawShares = roundDecimalDown(size.units, config.size);
  let rawUsd = (rawShares * rawPrice) / INTENT_DECIMAL_SCALE;
  if (decimalUnitPlaces(rawUsd) > config.amount) {
    rawUsd = roundDecimalUp(rawUsd, config.amount + 4);
    if (decimalUnitPlaces(rawUsd) > config.amount) {
      rawUsd = roundDecimalDown(rawUsd, config.amount);
    }
  }
  if (rawShares <= 0n || rawUsd <= 0n) return null;
  const collateralQuantum = decimalQuantum(POLYMARKET_COLLATERAL_DECIMALS);
  const shares = (rawShares / collateralQuantum).toString();
  const usd = (rawUsd / collateralQuantum).toString();
  return isBuy
    ? { makerAmount: usd, takerAmount: shares }
    : { makerAmount: shares, takerAmount: usd };
}

function roundedIntentAmounts(
  isBuy: boolean,
  size: IntentDecimal,
  price: IntentDecimal,
  config: (typeof POLYMARKET_ROUNDING_CONFIGS)[number],
): { makerAmount: string; takerAmount: string } | null {
  if (size.numericValue !== null && price.numericValue !== null) {
    return roundedNumberIntentAmounts(isBuy, size.numericValue, price.numericValue, config);
  }
  return roundedLosslessIntentAmounts(isBuy, size, price, config);
}

/** Bind every locally derivable artifact field to the caller's original plain-order intent. */
async function assertPolymarketOrderIntent(
  parsed: ParsedPolymarketServerOrder,
  params: PolymarketDirectCreateOrderParams,
  marketMapping: PolymarketMarketTokenMapping | PolymarketMarketTokenMappingResolver | undefined,
): Promise<void> {
  const owner = requireAddress(params.owner, 'polymarket');
  const signatureType = params.signatureType ?? 0;
  if (signatureType === 3) {
    const funder = requireAddress(params.funder, 'polymarket');
    if (funder.toLowerCase() === owner.toLowerCase()) {
      throw invalidServerOrder('funder must differ from owner for signatureType 3');
    }
    if (parsed.order.signer.toLowerCase() !== funder.toLowerCase()) {
      throw invalidServerOrder('does not match original order intent for signer/funder');
    }
    if (!parsed.owner || parsed.owner.toLowerCase() !== owner.toLowerCase()) {
      throw invalidServerOrder('does not match original order intent for owner');
    }
  } else {
    if (parsed.order.signer.toLowerCase() !== owner.toLowerCase()) {
      throw invalidServerOrder('does not match original order intent for owner');
    }
  }

  let marketId: string | undefined;
  let requestedOutcomeSide: 'YES' | 'NO' | undefined;
  if (params.asset !== undefined) {
    if (params.outcome !== undefined || params.outcomeSide !== undefined) {
      throw invalidServerOrder('does not match original order intent for asset selection');
    }
    if (parsed.order.tokenId !== intentUint(params.asset, 'asset')) {
      throw invalidServerOrder('does not match original order intent for asset/token id');
    }
  } else {
    const outcome = positiveCatalogId(params.outcome);
    if (
      !outcome ||
      (params.outcomeSide !== 'YES' && params.outcomeSide !== 'NO') ||
      parsed.marketId !== outcome
    ) {
      throw invalidServerOrder('does not match original order intent for outcome/market id');
    }
    marketId = outcome;
    requestedOutcomeSide = params.outcomeSide;
  }

  const expectedSide = params.isBuy ? '0' : '1';
  if (typeof params.isBuy !== 'boolean' || parsed.order.side !== expectedSide) {
    throw invalidServerOrder('does not match original order intent for side');
  }

  if (parsed.order.signatureType !== String(signatureType)) {
    throw invalidServerOrder('does not match original order intent for signature type');
  }
  const expectedMaker = signatureType === 0 ? owner : requireAddress(params.funder, 'polymarket');
  if (parsed.order.maker.toLowerCase() !== expectedMaker.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for maker/funder');
  }

  const expiration = intentExpiration(params.expiresAt ?? 0);
  if (parsed.order.expiration !== expiration) {
    throw invalidServerOrder('does not match original order intent for expiration');
  }
  const metadata = params.metadata ?? ZERO_BYTES32;
  if (parsed.order.metadata.toLowerCase() !== metadata.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for metadata');
  }
  const builder = params.builder ?? ZERO_BYTES32;
  if (parsed.order.builder.toLowerCase() !== builder.toLowerCase()) {
    throw invalidServerOrder('does not match original order intent for builder');
  }

  const price = intentDecimal(params.price, 'price');
  const size = intentDecimal(params.size, 'size');
  if (!respectsLimit(params.isBuy, price.units, parsed.order)) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }
  let matchedAmounts = false;
  for (let i = 0; i < POLYMARKET_ROUNDING_CONFIGS.length; i += 1) {
    const amounts = roundedIntentAmounts(
      params.isBuy,
      size,
      price,
      POLYMARKET_ROUNDING_CONFIGS[i]!,
    );
    if (
      amounts &&
      amounts.makerAmount === parsed.order.makerAmount &&
      amounts.takerAmount === parsed.order.takerAmount
    ) {
      matchedAmounts = true;
      break;
    }
  }
  if (!matchedAmounts) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }

  if (marketId !== undefined) {
    const mapping = await resolvePolymarketMarketTokenMapping(marketMapping, marketId);
    const expectedExchangeLower = mapping.negRisk
      ? POLYMARKET_NEG_RISK_CTF_EXCHANGE_LOWER
      : POLYMARKET_CTF_EXCHANGE_LOWER;
    if (parsed.domain.verifyingContract.toLowerCase() !== expectedExchangeLower) {
      throw invalidServerOrder(
        'does not match the verified market mapping for domain.verifyingContract',
      );
    }
    const expectedTokenId = requestedOutcomeSide === 'YES' ? mapping.yesTokenId : mapping.noTokenId;
    if (parsed.order.tokenId !== expectedTokenId) {
      throw invalidServerOrder('does not match original order intent for outcome/token id');
    }
  }
}

function orderMessage(order: PolymarketServerOrder): Record<string, unknown> {
  return {
    salt: order.salt,
    maker: order.maker,
    signer: order.signer,
    tokenId: order.tokenId,
    makerAmount: order.makerAmount,
    takerAmount: order.takerAmount,
    side: Number(order.side),
    signatureType: Number(order.signatureType),
    timestamp: order.timestamp,
    metadata: order.metadata,
    builder: order.builder,
  };
}

/**
 * Independently re-derive the complete server artifact before the wallet sees it. This is the
 * PRED Safe-helper house pattern: exact domain/types/message/order equality, then digest equality.
 */
function parsePolymarketServerOrder(unsigned: unknown): ParsedPolymarketServerOrder {
  const payload = asRecord(unsigned);
  if (!payload) throw invalidServerOrder('must be an object');
  if (payload.buildVersion !== POLYMARKET_SERVER_BUILD_VERSION) {
    throw invalidServerOrder(`must use buildVersion ${POLYMARKET_SERVER_BUILD_VERSION}`);
  }
  if (payload.primaryType !== 'Order') {
    throw invalidServerOrder('must use primaryType Order');
  }
  if (!equalCanonicalJson(payload.types, POLYMARKET_EIP712_TYPES)) {
    throw invalidServerOrder('does not use the canonical EIP-712 types');
  }

  const rawOrder = asRecord(payload.order);
  if (!rawOrder || !hasExactKeySet(rawOrder, POLYMARKET_ORDER_KEY_SET)) {
    throw invalidServerOrder('has an invalid order field set');
  }
  const side = requiredUint(rawOrder.side, 'order.side');
  if (side !== '0' && side !== '1') throw invalidServerOrder('has invalid order.side');
  const signatureType = requiredUint(rawOrder.signatureType, 'order.signatureType');
  if (
    signatureType !== '0' &&
    signatureType !== '1' &&
    signatureType !== '2' &&
    signatureType !== '3'
  ) {
    throw invalidServerOrder('has unsupported order.signatureType');
  }
  const order: PolymarketServerOrder = {
    salt: requiredUint(rawOrder.salt, 'order.salt'),
    maker: requiredAddress(rawOrder.maker, 'order.maker'),
    signer: requiredAddress(rawOrder.signer, 'order.signer'),
    tokenId: requiredUint(rawOrder.tokenId, 'order.tokenId'),
    makerAmount: requiredUint(rawOrder.makerAmount, 'order.makerAmount'),
    takerAmount: requiredUint(rawOrder.takerAmount, 'order.takerAmount'),
    side,
    signatureType,
    timestamp: requiredUint(rawOrder.timestamp, 'order.timestamp'),
    metadata: requiredBytes32(rawOrder.metadata, 'order.metadata'),
    builder: requiredBytes32(rawOrder.builder, 'order.builder'),
    expiration: requiredUint(rawOrder.expiration, 'order.expiration'),
  };
  if (BigInt(order.makerAmount) === 0n || BigInt(order.takerAmount) === 0n) {
    throw invalidServerOrder('has zero makerAmount or takerAmount');
  }
  if (BigInt(order.salt) > MAX_SAFE_INT_BIG) {
    throw invalidServerOrder('salt exceeds the safe-integer wire range');
  }
  const sameIdentity = order.maker.toLowerCase() === order.signer.toLowerCase();
  let parsedOwner: string | undefined;
  if (order.signatureType === '3') {
    if (!sameIdentity) {
      throw invalidServerOrder('deposit wallet order maker must equal signer');
    }
    const rawOwner = payload.owner;
    if (typeof rawOwner !== 'string' || !isAddress(rawOwner)) {
      throw invalidServerOrder('deposit wallet order is missing its EOA owner');
    }
    if (rawOwner.toLowerCase() === order.maker.toLowerCase()) {
      throw invalidServerOrder('deposit wallet owner must differ from the wallet');
    }
    parsedOwner = rawOwner;
  } else if ((order.signatureType === '0') !== sameIdentity) {
    throw invalidServerOrder('has inconsistent maker/signer identity semantics');
  }

  const rawDomain = asRecord(payload.domain);
  if (!rawDomain || !hasExactKeySet(rawDomain, POLYMARKET_DOMAIN_KEY_SET)) {
    throw invalidServerOrder('has an invalid domain field set');
  }
  const chainId = Number(rawDomain.chainId);
  const verifyingContract = requiredAddress(
    rawDomain.verifyingContract,
    'domain.verifyingContract',
  );
  const verifyingContractLower = verifyingContract.toLowerCase();
  if (
    rawDomain.name !== POLYMARKET_DOMAIN_NAME ||
    rawDomain.version !== POLYMARKET_DOMAIN_VERSION ||
    chainId !== POLYMARKET_CHAIN_ID ||
    (verifyingContractLower !== POLYMARKET_CTF_EXCHANGE_LOWER &&
      verifyingContractLower !== POLYMARKET_NEG_RISK_CTF_EXCHANGE_LOWER)
  ) {
    throw invalidServerOrder('has an unrecognized EIP-712 domain');
  }
  const domain = {
    name: POLYMARKET_DOMAIN_NAME,
    version: POLYMARKET_DOMAIN_VERSION,
    chainId: POLYMARKET_CHAIN_ID,
    verifyingContract,
  };

  const message = asRecord(payload.message);
  const expectedMessage = orderMessage(order);
  if (!message || !hasExactKeySet(message, POLYMARKET_MESSAGE_KEY_SET)) {
    throw invalidServerOrder('has an invalid message field set');
  }
  const domainHash =
    verifyingContractLower === POLYMARKET_CTF_EXCHANGE_LOWER
      ? POLYMARKET_CTF_DOMAIN_HASH
      : POLYMARKET_NEG_RISK_DOMAIN_HASH;
  let expectedHash: string;
  let messageHash: string;
  const exactMessageMatch =
    Object.is(message.salt, expectedMessage.salt) &&
    Object.is(message.maker, expectedMessage.maker) &&
    Object.is(message.signer, expectedMessage.signer) &&
    Object.is(message.tokenId, expectedMessage.tokenId) &&
    Object.is(message.makerAmount, expectedMessage.makerAmount) &&
    Object.is(message.takerAmount, expectedMessage.takerAmount) &&
    Object.is(message.side, expectedMessage.side) &&
    Object.is(message.signatureType, expectedMessage.signatureType) &&
    Object.is(message.timestamp, expectedMessage.timestamp) &&
    Object.is(message.metadata, expectedMessage.metadata) &&
    Object.is(message.builder, expectedMessage.builder);
  try {
    expectedHash = keccak256(
      concat(['0x1901', domainHash, POLYMARKET_ORDER_ENCODER.hash(expectedMessage)]),
    );
    messageHash = exactMessageMatch
      ? expectedHash
      : keccak256(concat(['0x1901', domainHash, POLYMARKET_ORDER_ENCODER.hash(message)]));
  } catch {
    throw invalidServerOrder('has invalid typed-data values');
  }
  if (messageHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw invalidServerOrder('message does not match the independently derived order');
  }
  const structHash = requiredString(payload.structHash, 'structHash');
  if (structHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw invalidServerOrder('structHash does not match the independently derived order');
  }

  const expiration = BigInt(order.expiration);
  const orderType = payload.orderType;
  const isMarketOrder = orderType === 'FAK' || orderType === 'FOK';
  if (
    !(
      (expiration === 0n && (orderType === 'GTC' || isMarketOrder)) ||
      (expiration > 0n && orderType === 'GTD')
    )
  ) {
    throw invalidServerOrder('orderType does not match order.expiration');
  }
  // Post-only is an unsigned relay flag and applies only to resting orders.
  const rawPostOnly = payload.postOnly;
  if (rawPostOnly !== undefined && typeof rawPostOnly !== 'boolean') {
    throw invalidServerOrder('has an invalid postOnly flag');
  }
  const postOnly = rawPostOnly === true;
  if (postOnly && isMarketOrder) {
    throw invalidServerOrder('postOnly is only valid on GTC or GTD orders');
  }
  const rawMarketId = payload.marketId;
  const marketId =
    typeof rawMarketId === 'number' && Number.isSafeInteger(rawMarketId) && rawMarketId >= 0
      ? String(rawMarketId)
      : typeof rawMarketId === 'string' && rawMarketId.trim()
        ? rawMarketId.trim()
        : undefined;
  if (rawMarketId !== undefined && marketId === undefined) {
    throw invalidServerOrder('has invalid marketId');
  }
  return {
    order,
    domain,
    message: expectedMessage,
    orderType,
    ...(postOnly ? { postOnly: true } : {}),
    ...(marketId === undefined ? {} : { marketId }),
    ...(parsedOwner ? { owner: parsedOwner } : {}),
  };
}

/** Build the official L1 ClobAuth typed data without retaining a key or signer. */
export function buildPolymarketL1AuthTypedData(
  address: string,
  timestamp: number,
  nonce = 0,
): {
  domain: typeof POLYMARKET_CLOB_AUTH_DOMAIN;
  types: typeof POLYMARKET_CLOB_AUTH_TYPES;
  primaryType: 'ClobAuth';
  message: { address: string; timestamp: string; nonce: number; message: string };
} {
  const owner = requireAddress(address, 'polymarket');
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw invalidServerOrder('ClobAuth timestamp must be a positive unix-seconds integer');
  }
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    throw invalidServerOrder('ClobAuth nonce must be a non-negative safe integer');
  }
  return {
    domain: POLYMARKET_CLOB_AUTH_DOMAIN,
    types: POLYMARKET_CLOB_AUTH_TYPES,
    primaryType: 'ClobAuth',
    message: { address: owner, timestamp: String(timestamp), nonce, message: CLOB_AUTH_MESSAGE },
  };
}

/** Sign and recover the official L1 credential attestation before sending it to the CLOB. */
export async function signPolymarketL1Auth(
  address: string,
  timestamp: number,
  nonce: number,
  signer: ClobTypedDataSigner,
): Promise<string> {
  const typedData = buildPolymarketL1AuthTypedData(address, timestamp, nonce);
  const signature = await signer.signTypedData(typedData);
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) {
    throw invalidServerOrder('ClobAuth signer returned an invalid signature');
  }
  let recovered: string;
  try {
    recovered = verifyTypedData(
      typedData.domain,
      ETHERS_POLYMARKET_AUTH_TYPES,
      typedData.message,
      signature,
    );
  } catch {
    throw invalidServerOrder('ClobAuth signer returned an unrecoverable signature');
  }
  if (recovered.toLowerCase() !== address.toLowerCase()) {
    throw invalidServerOrder('ClobAuth signature does not recover the requested wallet');
  }
  return signature;
}

/**
 * WARNING: Omitting `expectedIntent` performs structural verification only and provides no market,
 * side, or token binding. Prefer the client `createOrder` path, or always supply `expectedIntent`
 * with a trusted market mapping when calling this helper directly.
 */
export async function signPolymarketServerOrder(
  unsigned: unknown,
  signer: ClobTypedDataSigner,
  expectedOwner?: string,
  expectedIntent?: PolymarketDirectCreateOrderParams,
  marketMapping?: PolymarketMarketTokenMapping | PolymarketMarketTokenMappingResolver,
): Promise<ClobOrderSignature> {
  const protocol = asRecord(unsigned)?.polymarketProtocolVersion;
  if (protocol !== undefined && protocol !== 'v1') throw unsupportedProtocol();
  const parsed = parsePolymarketServerOrder(unsigned);
  const isDepositWallet = parsed.order.signatureType === '3';
  if (expectedOwner) {
    const owner = requireAddress(expectedOwner, 'polymarket');
    const expectedTarget = isDepositWallet ? parsed.owner : parsed.order.signer;
    if (!expectedTarget || owner.toLowerCase() !== expectedTarget.toLowerCase()) {
      throw invalidServerOrder('signer does not match the requested owner');
    }
  }
  if (expectedIntent) {
    if ((parsed.postOnly === true) !== (expectedIntent.postOnly === true)) {
      throw invalidServerOrder('postOnly does not match the requested intent');
    }
    await assertPolymarketOrderIntent(parsed, expectedIntent, marketMapping);
  }

  if (isDepositWallet) {
    if (!parsed.owner) {
      throw invalidServerOrder('deposit wallet order is missing its EOA owner');
    }
    const typedDataSignMessage = {
      contents: parsed.message,
      name: 'DepositWallet',
      version: '1',
      chainId: parsed.domain.chainId,
      verifyingContract: parsed.order.maker,
      salt: ZERO_BYTES32,
    };
    const innerSig = await signer.signTypedData({
      domain: parsed.domain,
      types: POLYMARKET_TYPED_DATA_SIGN_EIP712_TYPES,
      primaryType: 'TypedDataSign',
      message: typedDataSignMessage,
    });
    if (typeof innerSig !== 'string' || !SIGNATURE_RE.test(innerSig)) {
      throw invalidServerOrder('signer returned an invalid deposit wallet signature');
    }
    let recovered: string;
    try {
      recovered = verifyTypedData(
        parsed.domain,
        ETHERS_TYPED_DATA_SIGN_TYPES,
        typedDataSignMessage,
        innerSig,
      );
    } catch {
      throw invalidServerOrder('signer returned an unrecoverable deposit wallet signature');
    }
    if (recovered.toLowerCase() !== parsed.owner.toLowerCase()) {
      throw invalidServerOrder('deposit wallet signature does not recover to the order owner');
    }
    const suffix = polymarketDepositWalletSignatureSuffix(parsed.order, parsed.domain);
    return { signature: innerSig + suffix.slice(2) };
  }

  const signature = await signer.signTypedData({
    domain: parsed.domain,
    types: POLYMARKET_EIP712_TYPES,
    primaryType: 'Order',
    message: parsed.message,
  });
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) {
    throw invalidServerOrder('signer returned an invalid signature');
  }
  let recovered: string;
  try {
    recovered = verifyTypedData(
      parsed.domain,
      ETHERS_POLYMARKET_ORDER_TYPES,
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

/** Build the exact official POST /order body from the independently verified server artifact. */
export function buildPolymarketOrderPayload(
  unsigned: unknown,
  signature: string,
  apiKey: string,
): Record<string, unknown> {
  const parsed = parsePolymarketServerOrder(unsigned);
  if (parsed.order.signatureType === '3') {
    if (!DEPOSIT_WALLET_SIG_RE.test(signature)) {
      throw invalidServerOrder('deposit wallet signature must be 0x-prefixed hex bytes');
    }
    const suffix = polymarketDepositWalletSignatureSuffix(parsed.order, parsed.domain)
      .slice(2)
      .toLowerCase();
    const body = signature.slice(2).toLowerCase();
    if (body.length !== 65 * 2 + suffix.length || !body.endsWith(suffix)) {
      throw invalidServerOrder('deposit wallet signature must be the ERC-7739 wrap of this order');
    }
    if (parsed.owner) {
      const innerSig = `0x${body.slice(0, 65 * 2)}`;
      const digest = polymarketDepositWalletInnerDigest(parsed.order, parsed.domain);
      let recovered: string;
      try {
        recovered = recoverAddress(digest, innerSig);
      } catch {
        throw invalidServerOrder('deposit wallet inner signature is malformed');
      }
      if (recovered.toLowerCase() !== parsed.owner.toLowerCase()) {
        throw invalidServerOrder('deposit wallet signature does not recover to the order owner');
      }
    }
  } else {
    if (!SIGNATURE_RE.test(signature)) throw invalidServerOrder('has an invalid order signature');
  }
  if (!apiKey) throw invalidServerOrder('requires a CLOB API key');
  const order = parsed.order;
  return {
    deferExec: false,
    // Never hard-code false: a post-only artifact must stay maker-only on the direct path too.
    ...(parsed.orderType === 'GTC' || parsed.orderType === 'GTD'
      ? { postOnly: parsed.postOnly === true }
      : {}),
    order: {
      salt: Number(order.salt),
      maker: order.maker,
      signer: order.signer,
      tokenId: order.tokenId,
      makerAmount: order.makerAmount,
      takerAmount: order.takerAmount,
      side: order.side === '1' ? 'SELL' : 'BUY',
      signatureType: Number(order.signatureType),
      timestamp: order.timestamp,
      expiration: order.expiration,
      metadata: order.metadata,
      builder: order.builder,
      signature,
    },
    owner: apiKey,
    orderType: parsed.orderType,
  };
}

// 2026-11-07: Data API v1 retired on 2026-11-02 (every route answers HTTP 410).
// These names mirror the snake_case GET /v2/positions row schema.
interface PolymarketRawPosition {
  condition_id?: string;
  token_id?: string;
  outcome?: string;
  current_size?: string | number;
  avg_price?: string | number;
  current_price?: string | number;
  unrealized_pnl?: string | number;
  realized_pnl?: string | number;
}

interface PolymarketRawOpenOrder {
  id?: unknown;
  status?: unknown;
  market?: unknown;
  asset_id?: unknown;
  side?: unknown;
  original_size?: unknown;
  size_matched?: unknown;
  price?: unknown;
  order_type?: unknown;
  created_at?: unknown;
  [key: string]: unknown;
}

interface PolymarketOpenOrdersPage {
  next_cursor?: unknown;
  data?: unknown;
}

interface RequiredPolymarketL2Credentials {
  address: string;
  apiKey: string;
  secret: string;
  passphrase: string;
}

/**
 * Canonical CLOB L2 HMAC. This mirrors
 * the execution service's Polymarket client because the published SDK cannot depend on the
 * private server package. A cross-package parity test pins identical bytes.
 */
export function buildPolymarketHmacSignature(
  secret: string,
  timestamp: number,
  method: string,
  requestPath: string,
  body = '',
): string {
  if (!secret) throw new Error('buildPolymarketHmacSignature: secret is empty');
  const normalizedSecret = secret.replace(/-/g, '+').replace(/_/g, '/');
  const message = `${timestamp}${method}${requestPath}${body}`;
  return encodeBase64(computeHmac('sha256', decodeBase64(normalizedSecret), toUtf8Bytes(message)))
    .replaceAll('+', '-')
    .replaceAll('/', '_');
}

/** Build the execution-path-equivalent five CLOB L2 headers entirely in-process. */
export function buildPolymarketL2Headers(
  credentials: RequiredPolymarketL2Credentials,
  timestamp: number,
  method: string,
  requestPath: string,
  body = '',
): Record<string, string> {
  return {
    POLY_ADDRESS: credentials.address,
    POLY_SIGNATURE: buildPolymarketHmacSignature(
      credentials.secret,
      timestamp,
      method,
      requestPath,
      body,
    ),
    POLY_TIMESTAMP: `${timestamp}`,
    POLY_API_KEY: credentials.apiKey,
    POLY_PASSPHRASE: credentials.passphrase,
    'Content-Type': 'application/json',
  };
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// Postgres-safe instant range: 0001-01-01T00:00:00.000Z through 9999-12-31T23:59:59.999Z.
const MIN_TIMESTAMP_MS = -62_135_596_800_000;
const MAX_TIMESTAMP_MS = 253_402_300_799_999;
// Strict ISO 8601 only, so V8's timezone-dependent legacy parser never sees the input.
// A time of day must carry an explicit offset; a bare date is UTC midnight.
const STRICT_ISO_TIMESTAMP =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

function inTimestampRange(ms: number): boolean {
  return Number.isFinite(ms) && ms >= MIN_TIMESTAMP_MS && ms <= MAX_TIMESTAMP_MS;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999) return false;
  const maxDay =
    month === 2
      ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  return day >= 1 && day <= maxDay;
}

/** Normalize a venue timestamp to a UTC ISO string, or null when absent, malformed, or out of range. */
function isoTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const numeric = finiteNumber(trimmed);
    if (numeric !== null) {
      if (numeric < 0) return null;
      const ms = numeric >= 1_000_000_000_000 ? numeric : numeric * 1_000;
      return inTimestampRange(ms) ? new Date(ms).toISOString() : null;
    }
    const match = STRICT_ISO_TIMESTAMP.exec(trimmed);
    // Validate the literal calendar date before any offset moves the instant across a boundary.
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
    const parsed = Date.parse(trimmed);
    return inTimestampRange(parsed) ? new Date(parsed).toISOString() : null;
  }
  const numeric = finiteNumber(value);
  if (numeric !== null && numeric >= 0) {
    // Bounds are checked on the raw float so a fractional value cannot truncate into range.
    const ms = numeric >= 1_000_000_000_000 ? numeric : numeric * 1_000;
    return inTimestampRange(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function unsupported(verb: string): NotSupportedError {
  return new NotSupportedError({
    status: 0,
    code: 'NOT_SUPPORTED',
    message: `Polymarket ${verb} is not supported in the local account path: public user trades/activity remain hosted-served`,
    retryable: false,
    exchange: 'polymarket',
  });
}

/** Fold the CLOB status and matched size into the volume contract's order states. */
function observedOrderState(
  status: string,
  filled: number,
): 'open' | 'partially_filled' | 'filled' | 'cancelled' | 'unknown' {
  if (status === 'matched' || status === 'filled') return 'filled';
  if (status === 'canceled' || status === 'cancelled') return 'cancelled';
  // A resting order with matched size is partially filled; zero matched size means nothing executed.
  if (filled > 0) return 'partially_filled';
  if (status === 'live' || status === 'delayed' || status === 'unmatched') return 'open';
  return 'unknown';
}

/**
 * Polymarket venue-direct account reader. Public address reads use the data API;
 * owner open orders use caller-supplied CLOB L2 credentials only in this process.
 */
export class PolymarketAccountClient {
  private readonly fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  private readonly configuredAddress?: string;
  readonly #credentials: PolymarketVenueCredentials;
  private readonly clock: () => number;
  private readonly buildOrder?: PolymarketBuildOrder;
  private readonly reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  private readonly ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  private readonly volumeReporter?: SdkVolumeReporter;
  private readonly volumeAccountAlias?: string;
  readonly #credentialCache: LruCache<string, CachedPolymarketCredentials>;
  readonly #credentialRequests = new Map<string, Promise<CachedPolymarketCredentials>>();
  constructor(
    opts: {
      address?: string;
      apiKey?: string;
      secret?: string;
      passphrase?: string;
      fetchImpl?: typeof fetch;
      dataApiUrl?: string;
      clock?: () => number;
      buildOrder?: PolymarketBuildOrder;
      reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
      ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
      volumeReporter?: SdkVolumeReporter;
      volumeAccountAlias?: string;
      /** Max cached CLOB credential sets (default 256); the least recently used is evicted first. */
      credentialCacheMaxEntries?: number;
    } = {},
  ) {
    this.#credentialCache = new LruCache(
      opts.credentialCacheMaxEntries === undefined
        ? DEFAULT_CREDENTIAL_CACHE_MAX_ENTRIES
        : opts.credentialCacheMaxEntries,
    );
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.#baseUrl = accountBaseUrl(opts.dataApiUrl ?? DEFAULT_POLYMARKET_DATA_API_URL);
    this.configuredAddress = opts.address;
    this.#credentials = {
      address: opts.address,
      apiKey: opts.apiKey,
      secret: opts.secret,
      passphrase: opts.passphrase,
    };
    this.clock = opts.clock ?? Date.now;
    this.buildOrder = opts.buildOrder;
    this.reserveOrder = opts.reserveOrder;
    this.ackOrder = opts.ackOrder;
    this.volumeReporter = opts.volumeReporter;
    this.volumeAccountAlias = opts.volumeAccountAlias;
  }

  /** Whether this SDK instance can authenticate CLOB owner requests locally. */
  isConfigured(): boolean {
    const { address, apiKey, secret, passphrase } = this.#credentials;
    return Boolean(address && apiKey && secret && passphrase);
  }

  /** Configured address used by the unified `client.account` owner account id. */
  configuredAccountAddress(): string {
    return requireAddress(this.configuredAddress, 'polymarket');
  }

  /**
   * Derive the wallet's existing CLOB credentials, falling back to create for a new wallet/nonce.
   * The L1 signature and resulting credentials go only to the fixed CLOB origin and are cached here.
   */
  async getOrCreateApiCredentials(
    address: string,
    signer: ClobTypedDataSigner,
    nonce = 0,
  ): Promise<PolymarketApiCredentials> {
    const owner = requireAddress(address, 'polymarket');
    if (!Number.isSafeInteger(nonce) || nonce < 0) {
      throw invalidServerOrder('ClobAuth nonce must be a non-negative safe integer');
    }
    const timestamp = Math.floor(this.clock() / 1_000);
    // Verify this invocation's signer before any cache or in-flight entry can be returned.
    const signature = await signPolymarketL1Auth(owner, timestamp, nonce, signer);
    const verifiedSignerAddress = owner;
    const cacheKey = this.credentialCacheKey(owner, verifiedSignerAddress, nonce);
    const cached = this.#credentialCache.get(cacheKey);
    if (cached) return this.verifiedCredentials(cached, owner, verifiedSignerAddress);
    const pending = this.#credentialRequests.get(cacheKey);
    if (pending) {
      return this.verifiedCredentials(await pending, owner, verifiedSignerAddress);
    }

    const request = this.requestApiCredentials(owner, nonce, timestamp, signature)
      .then((derived) => {
        const entry = {
          account: owner,
          signerAddress: verifiedSignerAddress,
          credentials: derived,
        };
        this.#credentialCache.set(cacheKey, entry);
        return entry;
      })
      .finally(() => {
        this.#credentialRequests.delete(cacheKey);
      });
    this.#credentialRequests.set(cacheKey, request);
    return this.verifiedCredentials(await request, owner, verifiedSignerAddress);
  }

  /**
   * Build at Predictefy, independently verify and sign locally, then submit directly to the CLOB.
   * CLOB credentials never enter the Predictefy build request or any Predictefy origin.
   */
  async createOrder(
    params: PolymarketDirectCreateOrderParams,
    signer: ClobTypedDataSigner,
  ): Promise<PolymarketDirectOrderSubmission> {
    if (!this.buildOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_BASE_URL_REQUIRED',
        message:
          'Polymarket venue-direct createOrder requires a configured Predictefy execution build client',
        retryable: false,
        exchange: 'polymarket',
      });
    }
    const reserveOrder = this.reserveOrder;
    if (!reserveOrder) {
      throw new PredictefyError({
        status: 0,
        code: 'EXEC_RESERVATION_CLIENT_REQUIRED',
        message:
          'Polymarket venue-direct createOrder requires a configured Predictefy execution reservation client',
        retryable: false,
        exchange: 'polymarket',
      });
    }
    const built = await this.buildOrder(polymarketHostedBuildRequest(params));
    if (built.venue !== 'polymarket' || built.intent !== 'order') {
      throw invalidServerOrder('build response has the wrong venue or intent');
    }
    const protocol = asRecord(built.unsigned)?.polymarketProtocolVersion;
    if (protocol !== undefined && protocol !== 'v1') throw unsupportedProtocol();
    // Older builds have no adapter protocol evidence. Prove their market before any signature.
    if (protocol === undefined) {
      const marketId = positiveCatalogId(asRecord(built.unsigned)?.marketId);
      if (!marketId) throw unsupportedProtocol();
      const mapping = await this.marketTokenMapping(marketId);
      const token = asRecord(asRecord(built.unsigned)?.order)?.tokenId;
      if (token !== mapping.yesTokenId && token !== mapping.noTokenId) throw unsupportedProtocol();
    }
    const signed = await signPolymarketServerOrder(
      built.unsigned,
      signer,
      params.owner,
      params,
      (marketId) => this.marketTokenMapping(marketId),
    );
    const credentials = await this.resolveCredentials({ address: params.owner, signer });
    const payload = buildPolymarketOrderPayload(
      built.unsigned,
      signed.signature,
      credentials.apiKey,
    );
    // The signed salt is fixed before the write and survives an unknown venue outcome.
    const sentClientOrderId = String(asRecord(payload.order)?.salt ?? '');
    // Reserve after signing so the 120 s token is not spent on the signer.
    const reservation = await reserveOrder({
      venue: 'polymarket',
      executionId: built.executionId,
    });
    const exchange: PolymarketApprovalExchange =
      String(asRecord(asRecord(built.unsigned)?.domain)?.verifyingContract ?? '').toLowerCase() ===
      POLYMARKET_NEG_RISK_CTF_EXCHANGE_LOWER
        ? 'neg_risk'
        : 'ctf';
    const submitContext: OrderSubmitContext = {
      exchange,
      side: asRecord(asRecord(built.unsigned)?.order)?.side,
    };
    let raw: unknown;
    try {
      raw = await this.authedClobJson('POST', ORDER_PATH, credentials, payload, submitContext);
    } catch (error) {
      throw outcomeUnknown(error, built.executionId, sentClientOrderId) ?? error;
    }
    const response = asRecord(raw);
    if (response?.success === false) {
      const approvalError = orderApprovalError(409, response, submitContext);
      // Same guard as the 4xx path: a refusal that also shows a placed or filled order is
      // contradictory, so it never prompts and the caller must reconcile first (Codex r4 P1).
      if (showsPlacementOrFill(response, approvalError !== null)) {
        throw outcomeUnknown(
          invalidVenueResponse('Polymarket order rejection also showed placement or fill'),
          built.executionId,
          sentClientOrderId,
        );
      }
      if (approvalError) throw approvalError;
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_ORDER_REJECTED',
        message: 'Polymarket rejected the order',
        retryable: false,
        exchange: 'polymarket',
      });
    }
    let orderId: string;
    let status: string;
    try {
      if (response?.success !== true) {
        throw invalidVenueResponse('Polymarket order response omitted a success confirmation');
      }
      const parsedOrderId = stringValue(response.orderID);
      const parsedStatus = stringValue(response.status);
      if (!parsedOrderId || !parsedStatus) {
        throw invalidVenueResponse('Polymarket order response omitted orderID or status');
      }
      orderId = parsedOrderId;
      status = parsedStatus;
    } catch (error) {
      throw outcomeUnknown(error, built.executionId, sentClientOrderId) ?? error;
    }
    const acknowledgement = await this.acknowledge({
      venue: 'polymarket',
      executionId: built.executionId,
      venueRef: orderId,
      owner: params.owner,
      reservationToken: reservation.reservationToken,
    });
    const submission = {
      executionId: built.executionId,
      orderId,
      status: status.toLowerCase(),
      raw,
      ...acknowledgement,
    };
    // 2026-11-08: one placed observation after the venue accepts; never changes this result.
    reportPlacedOrder(this.volumeReporter, {
      venueId: 'polymarket',
      accountAlias: this.volumeAccountAlias ?? '',
      instrumentId: polymarketInstrumentId(params),
      outcomeId: params.outcomeSide ?? null,
      orderId,
      quantity: sdkVolumeAmount(params.size, 'share'),
      limitPrice: sdkVolumeAmount(params.price, 'USDC/share', 'USDC'),
      side: params.isBuy ? 'buy' : 'sell',
      orderType: 'limit',
    });
    return submission;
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

  /** Fetch one order's current CLOB state directly with cached or caller-derived credentials. */
  async fetchOrder(
    orderId: string,
    account: PolymarketAccountAuth,
  ): Promise<PolymarketDirectOrderStatus> {
    const id = this.requireOrderId(orderId);
    const credentials = await this.resolveCredentials(account);
    const path = `/data/order/${encodeURIComponent(id)}`;
    const raw = await this.authedClobJson('GET', path, credentials);
    const response = asRecord(raw);
    const returnedId = stringValue(response?.id);
    const status = stringValue(response?.status);
    const originalSize = finiteNumber(response?.original_size);
    const filled = finiteNumber(response?.size_matched);
    if (
      !response ||
      returnedId !== id ||
      !status ||
      originalSize === null ||
      originalSize < 0 ||
      filled === null ||
      filled < 0
    ) {
      throw invalidVenueResponse('Polymarket order-status response is incomplete or mismatched');
    }
    const observed = status.toLowerCase();
    // 2026-11-09: report the state the venue returned; never changes this result.
    reportOrderState(this.volumeReporter, {
      venueId: 'polymarket',
      accountAlias: this.volumeAccountAlias ?? '',
      orderId: id,
      orderState: observedOrderState(observed, filled),
      instrumentId: null,
      outcomeId: null,
    });
    return {
      orderId: id,
      status: observed,
      filled,
      remaining: Math.max(0, subtractDecimal(originalSize, filled)),
      raw,
    };
  }

  /** Cancel one order directly; report canceled only when the venue names the requested id. */
  async cancelOrder(
    orderId: string,
    account: PolymarketAccountAuth,
  ): Promise<PolymarketDirectCancelResult> {
    const id = this.requireOrderId(orderId);
    const credentials = await this.resolveCredentials(account);
    const raw = await this.authedClobJson('DELETE', ORDER_PATH, credentials, { orderID: id });
    const response = asRecord(raw);
    let wasCanceled = false;
    if (Array.isArray(response?.canceled)) {
      for (let i = 0; i < response.canceled.length; i += 1) {
        if (response.canceled[i] === id) {
          wasCanceled = true;
          break;
        }
      }
    }
    if (wasCanceled) {
      // 2026-11-09: report the observed state after the venue confirms the cancel.
      reportOrderState(this.volumeReporter, {
        venueId: 'polymarket',
        accountAlias: this.volumeAccountAlias ?? '',
        orderId: id,
        orderState: 'cancelled',
        instrumentId: null,
        outcomeId: null,
      });
      return { orderId: id, canceled: true, reason: null, raw };
    }
    const notCanceled = asRecord(response?.not_canceled);
    const reason = stringValue(notCanceled?.[id]);
    if (reason) return { orderId: id, canceled: false, reason, raw };
    throw invalidVenueResponse('Polymarket did not confirm the requested cancellation');
  }

  /**
   * Fetch current positions for a public Polymarket address. If `address` is omitted,
   * the configured address is used. Credentials never transit Predictefy servers.
   */
  async fetchPositions(address?: string): Promise<AccountPosition[]> {
    const user = requireAddress(address ?? this.configuredAddress, 'polymarket');
    // 2026-11-07: GET /v2/positions replaces the retired GET /positions.
    // v1 `sizeThreshold=0` removed rows with no size; v2 expresses that as filter_type=TOKENS
    // with filter_amount=0 (value in tokens), so the 100-position bound and meaning are kept.
    const page = await this.get<{ data?: PolymarketRawPosition[] } | undefined>('/v2/positions', {
      user,
      limit: 100,
      filter_type: 'TOKENS',
      filter_amount: 0,
      status: 'OPEN',
    });
    const rawRows = page?.data;
    if (!Array.isArray(rawRows) || rawRows.length === 0) return [];
    const positions: AccountPosition[] = [];
    for (let i = 0; i < rawRows.length; i += 1) {
      const pos = this.position(rawRows[i]!);
      if (pos !== null) positions.push(pos);
    }
    return positions;
  }

  /**
   * Fetch public Polymarket position value for an address. This is not spendable
   * cash; it is labeled `USDC_POSITIONS_VALUE`. Credentials never transit Predictefy.
   */
  async fetchBalance(address?: string): Promise<AccountBalance[]> {
    const user = requireAddress(address ?? this.configuredAddress, 'polymarket');
    // 2026-11-07: GET /v2/value replaces the retired GET /value and wraps its
    // payload in `data`. A recorded zero value stays 0.
    const raw = await this.get<unknown>('/v2/value', { user });
    const total = this.value(raw);
    return [
      {
        venue: 'polymarket',
        currency: 'USDC_POSITIONS_VALUE',
        total,
        available: total,
        locked: 0,
        kind: 'positions_value',
        raw,
      },
    ];
  }

  /**
   * Fetch every owner open order directly from the CLOB for one explicit account. Optional filters
   * apply the venue's market and `asset_id` fields. `assetId` requires `marketId` (the Polymarket
   * condition ID), else this throws before any credential lookup or network call. L2 credentials
   * never reach Predictefy.
   */
  async fetchOpenOrders(
    account: PolymarketAccountAuth,
    filter: PolymarketOpenOrdersFilter = {},
  ): Promise<AccountOpenOrderRow[]> {
    const market = typeof filter?.marketId === 'string' ? filter.marketId.trim() : '';
    const asset = typeof filter?.assetId === 'string' ? filter.assetId.trim() : '';
    // Polymarket answers HTTP 400 "asset_id requires market" from 2026-12-14, so fail closed here.
    if (asset && !market) {
      throw new ValidationError({
        status: 400,
        code: 'POLYMARKET_OPEN_ORDERS_ASSET_REQUIRES_MARKET',
        message:
          'Polymarket GET /data/orders requires marketId (the market condition ID) when filtering by assetId',
        retryable: false,
        exchange: 'polymarket',
      });
    }
    const credentials = await this.resolveCredentials(account);
    const timestamp = Math.floor(this.clock() / 1_000);
    // The official client signs only the endpoint path, not its pagination/filter query string.
    const headers = buildPolymarketL2Headers(credentials, timestamp, 'GET', OPEN_ORDERS_PATH);
    const pageHeaders = { accept: 'application/json', ...headers };
    const query: Record<string, unknown> = { next_cursor: INITIAL_CURSOR };
    if (market) query.market = market;
    if (asset) query.asset_id = asset;
    const orders: AccountOpenOrderRow[] = [];
    const seenOrderIds = new Set<string>();
    const seenCursors = new Set<string>([INITIAL_CURSOR]);
    let cursor = INITIAL_CURSOR;

    for (let page = 0; page < MAX_OPEN_ORDER_PAGES; page++) {
      query.next_cursor = cursor;
      const response = await this.getOpenOrdersPage(pageHeaders, query);
      if (!Array.isArray(response.data)) {
        throw new NetworkError({
          status: 0,
          code: 'VENUE_INVALID_RESPONSE',
          message: 'Polymarket open-orders response omitted the data array',
          retryable: true,
          exchange: 'polymarket',
        });
      }

      for (const value of response.data) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
        const order = this.openOrder(value as PolymarketRawOpenOrder);
        if (!order || seenOrderIds.has(order.orderId)) continue;
        seenOrderIds.add(order.orderId);
        orders.push(order);
      }

      const nextCursor = stringValue(response.next_cursor);
      if (!nextCursor || nextCursor === END_CURSOR || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return orders;
  }

  async fetchClosedOrders(): Promise<never> {
    throw unsupported('fetchClosedOrders');
  }

  async fetchMyTrades(): Promise<never> {
    throw unsupported('fetchMyTrades');
  }

  private credentialCacheKey(account: string, signerAddress: string, nonce: number): string {
    return `${account.toLowerCase()}:${signerAddress.toLowerCase()}:${nonce}`;
  }

  private verifiedCredentials(
    entry: CachedPolymarketCredentials,
    account: string,
    signerAddress: string,
  ): PolymarketApiCredentials {
    if (
      entry.account.toLowerCase() !== account.toLowerCase() ||
      entry.signerAddress.toLowerCase() !== signerAddress.toLowerCase()
    ) {
      throw invalidServerOrder('credential cache identity does not match the verified signer');
    }
    return entry.credentials;
  }

  private requiredCredentials(
    address: string,
    credentials: PolymarketApiCredentials,
  ): RequiredPolymarketL2Credentials {
    return { address: requireAddress(address, 'polymarket'), ...credentials };
  }

  private async requestApiCredentials(
    address: string,
    nonce: number,
    timestamp: number,
    signature: string,
  ): Promise<PolymarketApiCredentials> {
    const headers = {
      POLY_ADDRESS: address,
      POLY_SIGNATURE: signature,
      POLY_TIMESTAMP: String(timestamp),
      POLY_NONCE: String(nonce),
    };

    // Derive first for the common returning-wallet case, then create with the same nonce
    // when no credential exists yet.
    try {
      const derived = await this.clobJson('GET', DERIVE_API_KEY_PATH, { headers });
      return this.parseApiCredentials(derived);
    } catch {
      const created = await this.clobJson('POST', CREATE_API_KEY_PATH, { headers });
      return this.parseApiCredentials(created);
    }
  }

  private async marketTokenMapping(marketId: string): Promise<PolymarketMarketTokenMapping> {
    const raw = await this.gammaJson(`/markets/${encodeURIComponent(marketId)}`);
    const mapping = parseGammaMarketTokenMapping(raw);
    if (!mapping) {
      throw invalidVenueResponse('Polymarket Gamma market response omitted valid token data');
    }
    if (mapping.marketId !== marketId) {
      throw invalidVenueResponse(
        'Polymarket Gamma market response returned a mismatched market id',
      );
    }
    return mapping;
  }

  private parseApiCredentials(raw: unknown): PolymarketApiCredentials {
    const response = asRecord(raw);
    // The direct endpoint documents `apiKey`; the vendored official client normalizes it to `key`.
    const apiKey = stringValue(response?.apiKey) ?? stringValue(response?.key);
    const secret = stringValue(response?.secret);
    const passphrase = stringValue(response?.passphrase);
    if (!apiKey || !secret || !passphrase) {
      throw invalidVenueResponse('Polymarket credential response is incomplete');
    }
    return { apiKey, secret, passphrase };
  }

  private async resolveCredentials(
    account: PolymarketAccountAuth,
  ): Promise<RequiredPolymarketL2Credentials> {
    if (!account || typeof account !== 'object') {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'polymarket authenticated requests require an explicit account address',
        retryable: false,
        exchange: 'polymarket',
      });
    }
    const address = requireAddress(account.address, 'polymarket');
    const configured = this.configuredCredentials(address);
    if (configured) return configured;
    if (!account.signer) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message:
          "polymarket authenticated requests require credentials configured for the explicit account or that account's wallet signer",
        retryable: false,
        exchange: 'polymarket',
      });
    }
    const credentials = await this.getOrCreateApiCredentials(address, account.signer);
    return this.requiredCredentials(address, credentials);
  }

  private configuredCredentials(address: string): RequiredPolymarketL2Credentials | null {
    const { address: configuredAddress, apiKey, secret, passphrase } = this.#credentials;
    if (!configuredAddress || !apiKey || !secret || !passphrase) return null;
    const normalized = requireAddress(configuredAddress, 'polymarket');
    if (normalized.toLowerCase() !== address.toLowerCase()) return null;
    return { address: normalized, apiKey, secret, passphrase };
  }

  private requireOrderId(orderId: string): string {
    const id = orderId.trim();
    if (!id) throw invalidServerOrder('requires a non-empty venue order id');
    return id;
  }

  private async authedClobJson(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    credentials: RequiredPolymarketL2Credentials,
    payload?: unknown,
    orderSubmit?: OrderSubmitContext,
  ): Promise<unknown> {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const timestamp = Math.floor(this.clock() / 1_000);
    const headers = buildPolymarketL2Headers(credentials, timestamp, method, path, body);
    return this.clobJson(
      method,
      path,
      {
        headers,
        ...(payload === undefined ? {} : { body }),
      },
      orderSubmit,
    );
  }

  private async clobJson(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    init: { headers: Record<string, string>; body?: string },
    orderSubmit?: OrderSubmitContext,
  ): Promise<unknown> {
    let response: Response;
    try {
      // Redirects are refused so wallet auth and CLOB credentials cannot cross the fixed venue host.
      response = await this.fetchImpl(`${POLYMARKET_CLOB_URL}${path}`, {
        method,
        headers: init.headers,
        body: init.body,
        redirect: 'error',
      });
    } catch (error) {
      throw clobNetworkError(error);
    }

    let raw: unknown;
    let rawText = '';
    // Only an order submission's 4xx can mean "approve max pUSD first" (or, on a SELL, "approve
    // conditional tokens first"); cancels and reads never classify approval text, and a
    // non-429 4xx proves the venue refused before placing.
    const approvalCheck =
      orderSubmit &&
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 429 &&
      response.status !== HTTP_TOO_EARLY
        ? orderSubmit
        : null;
    try {
      rawText = await response.text();
      raw = rawText ? JSON.parse(rawText) : null;
    } catch {
      const textError = approvalCheck
        ? orderApprovalError(response.status, rawText, approvalCheck)
        : null;
      // An unreadable order-submit body that shows placement or fill evidence is contradictory: it
      // never prompts for approval, is never retryable and stays an unknown outcome to reconcile.
      const claimsPlaced =
        orderSubmit !== undefined &&
        showsPlacementOrFill(rawText, textError !== null || response.status === HTTP_TOO_EARLY);
      // A non-JSON 425 (for example plain text `Too Early`) keeps its maintenance classification.
      if (response.status === HTTP_TOO_EARLY && !claimsPlaced) throw tooEarlyError(false);
      if (textError && !claimsPlaced) throw textError;
      const error = invalidVenueResponse('Polymarket CLOB returned unreadable JSON');
      if (response.status >= 400 && response.status < 500 && !claimsPlaced) {
        definitiveOutcomeErrors.add(error);
      }
      throw error;
    }
    if (response.ok) return raw;

    const approvalError = approvalCheck
      ? orderApprovalError(response.status, raw, approvalCheck)
      : null;
    // A refusal that also shows a placed or filled order is contradictory: it never asks for
    // approval, and the HTTP error is marked so the order submit reports an unknown outcome that
    // the caller must reconcile (Codex r1 P1 #3).
    const claimsPlaced =
      orderSubmit !== undefined &&
      showsPlacementOrFill(raw, approvalError !== null || response.status === HTTP_TOO_EARLY);
    if (approvalError && !claimsPlaced) throw approvalError;

    const error = new NetworkError({
      status: response.status,
      code: 'VENUE_HTTP_ERROR',
      message:
        response.status === HTTP_TOO_EARLY && !claimsPlaced
          ? POLYMARKET_TOO_EARLY_MESSAGE
          : `Polymarket CLOB request failed with HTTP ${response.status}`,
      // 425 is a pre-match refusal (engine restarting or close-only): retrying after the window is
      // safe. Nothing in the SDK retries it automatically. No status is retryable once the answer
      // shows placement evidence, because a second POST could execute the order twice.
      retryable:
        !claimsPlaced &&
        (response.status === 429 || response.status === HTTP_TOO_EARLY || response.status >= 500),
      exchange: 'polymarket',
    });
    if (claimsPlaced) placementEvidenceErrors.add(error);
    throw error;
  }

  private async gammaJson(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${POLYMARKET_GAMMA_URL}${path}`, {
        method: 'GET',
        redirect: 'error',
      });
    } catch {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_NETWORK_ERROR',
        message: 'Polymarket Gamma request failed',
        retryable: true,
        exchange: 'polymarket',
      });
    }

    let raw: unknown;
    try {
      const text = await response.text();
      raw = text ? JSON.parse(text) : null;
    } catch {
      throw invalidVenueResponse('Polymarket Gamma returned unreadable JSON');
    }
    if (response.ok) return raw;

    throw new NetworkError({
      status: response.status,
      code: 'VENUE_HTTP_ERROR',
      message: `Polymarket Gamma request failed with HTTP ${response.status}`,
      retryable: response.status === 429 || response.status >= 500,
      exchange: 'polymarket',
    });
  }

  private async get<T>(path: string, query: Record<string, unknown>): Promise<T> {
    const qs = buildQuery(query);
    return fetchVenueJson<T>(this.fetchImpl, `${this.#baseUrl}${path}${qs ? `?${qs}` : ''}`, {
      method: 'GET',
      // 2026-11-07: no User-Agent on purpose. Browsers forbid setting it, and the runtime default passes Cloudflare.
      headers: { accept: 'application/json' },
      redirect: 'error',
    });
  }

  private async getOpenOrdersPage(
    headers: Record<string, string>,
    query: Record<string, unknown>,
  ): Promise<PolymarketOpenOrdersPage> {
    const qs = buildQuery(query);
    return (await this.clobJson('GET', `${OPEN_ORDERS_PATH}?${qs}`, {
      headers,
    })) as PolymarketOpenOrdersPage;
  }

  private position(raw: PolymarketRawPosition): AccountPosition | null {
    const size = finiteNumber(raw.current_size);
    if (size == null || size === 0) return null;
    return {
      venue: 'polymarket',
      marketId: raw.condition_id ?? '',
      outcomeId: raw.token_id ?? '',
      outcomeLabel: raw.outcome ?? undefined,
      size,
      entryPrice: finiteNumber(raw.avg_price) ?? undefined,
      currentPrice: finiteNumber(raw.current_price) ?? undefined,
      unrealizedPnl: finiteNumber(raw.unrealized_pnl) ?? undefined,
      realizedPnl: finiteNumber(raw.realized_pnl) ?? undefined,
      raw,
    };
  }

  private openOrder(raw: PolymarketRawOpenOrder): AccountOpenOrderRow | null {
    const orderId = stringValue(raw.id);
    const marketId = stringValue(raw.market);
    if (!orderId || !marketId) return null;
    const side = stringValue(raw.side)?.toLowerCase();
    const nativeType = stringValue(raw.order_type)?.toLowerCase();
    const originalSize = finiteNumber(raw.original_size);
    const filledSize = finiteNumber(raw.size_matched);
    return {
      venue: 'polymarket',
      accountId: 'owner',
      orderId,
      marketId,
      canonicalMarketId: `polymarket:${marketId}`,
      outcomeId: stringValue(raw.asset_id),
      side: side === 'buy' || side === 'sell' ? side : null,
      orderType:
        nativeType === 'gtc' || nativeType === 'gtd' ? 'limit' : nativeType ? 'other' : null,
      limitPrice: finiteNumber(raw.price),
      originalSize,
      filledSize,
      remainingSize:
        originalSize === null || filledSize === null
          ? null
          : Math.max(0, subtractDecimal(originalSize, filledSize)),
      status: stringValue(raw.status)?.toLowerCase() ?? 'unknown',
      createdAt: isoTimestamp(raw.created_at),
      updatedAt: null,
      raw,
    };
  }

  private value(raw: unknown): number {
    // 2026-11-07, authority 05:24Z: data must contain the one portfolio-value row.
    // A wallet without positions has a real value of zero; null data is malformed.
    const data = asRecord(asRecord(raw)?.data);
    const value = finiteNumber(data?.value);
    if (value === null) {
      throw invalidVenueResponse('Polymarket value response omitted a valid data.value');
    }
    return value;
  }
}

// --- Wave 2 Direct zero-hop adapter ---

export interface PolymarketDirectAdapterOptions {
  origin?: string;
  address: string;
  privateKeyHex: string;
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
  signatureType?: 0 | 1 | 2 | 3;
  funder?: string;
  chainId?: number;
  /** Instances are borrowed. Constructors create owned signers. False forces JS. */
  nativeSigner?: DirectPolymarketSigner | DirectNativeAddon['PolymarketSigner'] | false;
}

class OffStepSizeError extends Error {}

const VALID_POLYMARKET_TICK_UNITS = new Set<bigint>([1000n, 100n, 50n, 25n, 10n, 1n]);
const DIRECT_REJECT_STATUSES = new Set(['rejected', 'failed', 'invalid']);
const DIRECT_ACCEPTED_STATUSES = new Set(['live', 'matched', 'delayed', 'unmatched']);

function amounts(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
  const price = directPriceUnits(order, spec, 'polymarket', salt);
  directCheck(VALID_POLYMARKET_TICK_UNITS.has(parseUnits(spec.tickSize, 4)));
  // V2 assesses fees separately. The signed legs are gross, both at six decimals.
  directCheck(
    Number.isInteger(spec.feeRateBps) && spec.feeRateBps >= 0 && spec.feeRateBps <= 10000,
  );
  directCheck(order.size <= Math.floor(Number.MAX_SAFE_INTEGER / 1e6));
  const { units, scale } = directToScaledDecimal(order.size);
  const divisor = pow10BigInt(scale);
  if ((units * 100n) % divisor !== 0n)
    throw new OffStepSizeError('Polymarket order size must be a multiple of 0.01');
  const hundredths = (units * 100n) / divisor;
  directCheck(hundredths > 0n);
  const shares = String(hundredths * 10000n);
  const cash = String(price * hundredths);
  return order.side === 'buy'
    ? { makerAmount: cash, takerAmount: shares, side: 0 }
    : { makerAmount: shares, takerAmount: cash, side: 1 };
}

// exec-core ABI 1 uses little-endian integers and raw address bytes. The final
// 64 zero bytes are the default metadata and builder.
function packed(
  order: ReturnType<typeof amounts> & {
    salt: number;
    timestamp: string;
    signatureType: number;
    maker: string;
    signer: string;
    tokenId: string;
  },
  negRisk: boolean,
) {
  const buf = Buffer.alloc(192);
  buf.set([1, 0, 0, order.side, order.signatureType, Number(negRisk)]);
  buf.writeBigUInt64LE(BigInt(order.salt), 8);
  buf.writeBigUInt64LE(BigInt(order.timestamp), 16);
  buf.write(order.maker.slice(2), 24, 'hex');
  buf.write(order.signer.slice(2), 44, 'hex');
  buf.set(Buffer.from(BigInt(order.tokenId).toString(16).padStart(64, '0'), 'hex').reverse(), 64);
  buf.writeBigUInt64LE(BigInt(order.makerAmount), 96);
  buf.writeBigUInt64LE(BigInt(order.takerAmount), 112);
  return buf;
}

// Strict JSON parser for direct max-pUSD refusal checks: rejects duplicate object keys
// (e.g. {"orderID":"v","orderID":null}) so a trailing null can never hide placement evidence.
function parseStrictJson(text: string): { ok: true; value: unknown } | { ok: false } {
  let pos = 0;
  const len = text.length;
  const skipWs = () => {
    while (pos < len) {
      const code = text.charCodeAt(pos);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) pos += 1;
      else break;
    }
  };
  const readString = (): string | null => {
    if (text.charCodeAt(pos) !== 0x22) return null;
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x22) {
        pos += 1;
        try {
          return JSON.parse(text.slice(start, pos)) as string;
        } catch {
          return null;
        }
      }
      if (ch === 0x5c) pos += 2;
      else if (ch < 0x20) return null;
      else pos += 1;
    }
    return null;
  };
  const parseValue = (depth: number): { ok: true; value: unknown } | { ok: false } => {
    if (depth > 32) return { ok: false };
    skipWs();
    if (pos >= len) return { ok: false };
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) {
      pos += 1;
      const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos += 1;
        return { ok: true, value: { ...obj } };
      }
      while (pos < len) {
        skipWs();
        const key = readString();
        if (key === null || key in obj) return { ok: false };
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) return { ok: false };
        pos += 1;
        const val = parseValue(depth + 1);
        if (!val.ok) return { ok: false };
        obj[key] = val.value;
        skipWs();
        if (pos >= len) return { ok: false };
        const sep = text.charCodeAt(pos);
        if (sep === 0x7d) {
          pos += 1;
          return { ok: true, value: { ...obj } };
        }
        if (sep !== 0x2c) return { ok: false };
        pos += 1;
      }
      return { ok: false };
    }
    if (ch === 0x5b) {
      pos += 1;
      const arr: unknown[] = [];
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos += 1;
        return { ok: true, value: arr };
      }
      while (pos < len) {
        const item = parseValue(depth + 1);
        if (!item.ok) return { ok: false };
        arr.push(item.value);
        skipWs();
        if (pos >= len) return { ok: false };
        const sep = text.charCodeAt(pos);
        if (sep === 0x5d) {
          pos += 1;
          return { ok: true, value: arr };
        }
        if (sep !== 0x2c) return { ok: false };
        pos += 1;
      }
      return { ok: false };
    }
    if (ch === 0x22) {
      const str = readString();
      return str === null ? { ok: false } : { ok: true, value: str };
    }
    const start = pos;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (
        c === 0x2c ||
        c === 0x5d ||
        c === 0x7d ||
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d
      )
        break;
      pos += 1;
    }
    try {
      const parsed: unknown = JSON.parse(text.slice(start, pos));
      if (typeof parsed === 'number' && !Number.isFinite(parsed)) return { ok: false };
      return { ok: true, value: parsed };
    } catch {
      return { ok: false };
    }
  };
  const parsed = parseValue(0);
  if (!parsed.ok) return { ok: false };
  skipWs();
  return pos === len ? parsed : { ok: false };
}

const DIRECT_MAX_PUSD_TEXT_LIMIT = 4096;
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });

function isDirectMaxPusdRefusal(response: VenueResponse): boolean {
  if (!Number.isInteger(response.status) || !Buffer.isBuffer(response.body)) return false;
  const ok = response.status >= 200 && response.status < 300;
  if (
    !ok &&
    (response.status < 400 ||
      response.status >= 500 ||
      response.status === 408 ||
      response.status === 425 ||
      response.status === 429)
  ) {
    return false;
  }
  let text: string;
  try {
    text = UTF8_STRICT_DECODER.decode(response.body);
  } catch {
    return false;
  }
  if (text.length === 0 || text.length > DIRECT_MAX_PUSD_TEXT_LIMIT) return false;
  let payload: unknown;
  const parsed = parseStrictJson(text);
  if (parsed.ok) {
    payload = parsed.value;
  } else {
    // Broken or duplicate-key JSON may hide an order ID, so leave the outcome unknown.
    if (JSON_CHARS_RE.test(text)) return false;
    payload = text;
  }
  if (ok) {
    const rec = asRecord(payload);
    if (!rec || rec.success !== false) return false;
  }
  if (!detectPolymarketMaxPusdApprovalRequirement(payload)) return false;
  if (showsPlacementOrFill(payload, true)) return false;
  return true;
}

export class PolymarketDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'polymarket';
  readonly origin: string;
  readonly #address: string;
  readonly #maker: string;
  readonly #chainId: number;
  readonly #signatureType: 0 | 1 | 2 | 3;
  readonly #ctfDomainHash: string;
  readonly #negRiskDomainHash: string;
  #apiKey: string;
  #passphrase: string;
  #key = Buffer.alloc(32);
  #signingKey?: DirectSigningKey;
  #secret = Buffer.alloc(0);
  #native?: DirectPolymarketSigner;
  #owned = false;
  #closed = false;

  constructor(options: PolymarketDirectAdapterOptions) {
    this.origin = originOf(options?.origin ?? POLYMARKET_CLOB_URL);
    try {
      const {
        address,
        privateKeyHex,
        apiKey,
        apiSecret,
        apiPassphrase,
        signatureType = 0,
        funder = address,
        chainId = 137,
        nativeSigner,
      } = options;
      directCheck(directValidId(privateKeyHex) && DIRECT_PRIVKEY_RE.test(privateKeyHex));
      this.#key.write(privateKeyHex.slice(-64), 'hex');
      this.#address = directGetAddress(address);
      this.#maker = directGetAddress(funder);
      const signingKey = new DirectSigningKey(this.#key);
      directCheck(directComputeAddress(signingKey) === this.#address);
      directCheck(
        (signatureType === 0 ||
          signatureType === 1 ||
          signatureType === 2 ||
          signatureType === 3) &&
          this.#maker !== DirectZeroAddress &&
          (signatureType === 0) === (this.#address === this.#maker),
      );
      directCheck(Number.isSafeInteger(chainId) && chainId > 0);
      directCheck(signatureType !== 3 || chainId === POLYMARKET_CHAIN_ID);
      this.#chainId = chainId;
      this.#signatureType = signatureType;
      this.#ctfDomainHash =
        chainId === POLYMARKET_CHAIN_ID
          ? POLYMARKET_CTF_DOMAIN_HASH
          : TypedDataEncoder.hashDomain({
              name: POLYMARKET_DOMAIN_NAME,
              version: POLYMARKET_DOMAIN_VERSION,
              chainId,
              verifyingContract: POLYMARKET_CTF_EXCHANGE,
            });
      this.#negRiskDomainHash =
        chainId === POLYMARKET_CHAIN_ID
          ? POLYMARKET_NEG_RISK_DOMAIN_HASH
          : TypedDataEncoder.hashDomain({
              name: POLYMARKET_DOMAIN_NAME,
              version: POLYMARKET_DOMAIN_VERSION,
              chainId,
              verifyingContract: POLYMARKET_NEG_RISK_CTF_EXCHANGE,
            });
      directCheck(
        directValidId(apiKey) &&
          directValidId(apiPassphrase) &&
          directValidId(apiSecret) &&
          DIRECT_SECRET_RE.test(apiSecret),
      );
      this.#apiKey = apiKey;
      this.#passphrase = apiPassphrase;
      this.#secret = Buffer.alloc(Buffer.byteLength(apiSecret, 'base64'));
      directCheck(
        this.#secret.write(apiSecret, 'base64') === this.#secret.length && this.#secret.length > 0,
      );
      if (chainId === 137 && signatureType !== 3 && nativeSigner !== false) {
        const signer = nativeSigner ?? directNativeAddon()?.PolymarketSigner;
        this.#owned = typeof signer === 'function';
        this.#native = typeof signer === 'function' ? new signer(this.#key) : signer;
        if (this.#native) this.#key.fill(0);
      }
      if (!this.#native) {
        this.#signingKey = signingKey;
      }
    } catch {
      this.close();
      throw Error('Invalid Polymarket credentials');
    }
  }

  #request(method: 'POST' | 'DELETE', body: string, now: number) {
    const timestamp = String(Math.floor(now / 1000));
    const signature = directCreateHmac('sha256', this.#secret)
      .update(timestamp + method + '/order' + body)
      .digest('base64')
      .replaceAll('+', '-')
      .replaceAll('/', '_');
    const headers = {
      'Content-Type': 'application/json',
      POLY_ADDRESS: this.#address,
      POLY_SIGNATURE: signature,
      POLY_TIMESTAMP: timestamp,
      POLY_API_KEY: this.#apiKey,
      POLY_PASSPHRASE: this.#passphrase,
    };
    return { method, path: '/order', headers, body };
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Polymarket adapter closed');
    try {
      const legs = amounts(order, spec, salt);
      const negRisk = spec.negRisk;
      directCheck(typeof negRisk === 'boolean');
      const verifyingContract = negRisk
        ? POLYMARKET_NEG_RISK_CTF_EXCHANGE
        : POLYMARKET_CTF_EXCHANGE;
      directCheck(
        spec.exchangeContract === null ||
          directGetAddress(spec.exchangeContract) === verifyingContract,
      );
      const tokenId = spec.extra?.tokenId ?? order.outcomeId;
      directCheck(
        directValidId(tokenId) &&
          DIRECT_TOKEN_ID_RE.test(tokenId) &&
          BigInt(tokenId) < UINT256_LIMIT,
      );
      const now = Date.now();
      const isDepositWallet = this.#signatureType === 3;
      const message = {
        salt,
        maker: this.#maker,
        signer: isDepositWallet ? this.#maker : this.#address,
        tokenId,
        ...legs,
        signatureType: this.#signatureType,
        timestamp: String(now),
        metadata: DirectZeroHash,
        builder: DirectZeroHash,
      };
      const isNegRisk = verifyingContract === POLYMARKET_NEG_RISK_CTF_EXCHANGE;
      let signature: string;
      if (isDepositWallet) {
        const signingKey = this.#signingKey;
        directCheck(signingKey !== undefined && this.#chainId === POLYMARKET_CHAIN_ID);
        const domain = {
          name: POLYMARKET_DOMAIN_NAME,
          version: POLYMARKET_DOMAIN_VERSION,
          chainId: POLYMARKET_CHAIN_ID,
          verifyingContract,
        };
        const side: '0' | '1' = legs.side === 0 ? '0' : '1';
        const depositOrder: PolymarketServerOrder = {
          salt: String(salt),
          maker: this.#maker,
          signer: this.#maker,
          tokenId,
          makerAmount: legs.makerAmount,
          takerAmount: legs.takerAmount,
          side,
          signatureType: '3',
          timestamp: String(now),
          metadata: DirectZeroHash,
          builder: DirectZeroHash,
          expiration: '0',
        };
        const innerDigest = polymarketDepositWalletInnerDigest(depositOrder, domain);
        const innerSig = signingKey.sign(innerDigest).serialized;
        directCheck(recoverAddress(innerDigest, innerSig) === this.#address);
        const suffix = polymarketDepositWalletSignatureSuffix(depositOrder, domain);
        signature = innerSig + suffix.slice(2);
      } else {
        const domainHash = isNegRisk ? this.#negRiskDomainHash : this.#ctfDomainHash;
        const digest = keccak256(
          concat(['0x1901', domainHash, POLYMARKET_ORDER_ENCODER.hash(message)]),
        );
        if (this.#native) {
          const out = Buffer.alloc(97);
          directCheck(this.#native.signOrder(packed(message, isNegRisk), out) === 0);
          signature = hexlify(out.subarray(32));
          directCheck(
            hexlify(out.subarray(0, 32)) === digest &&
              recoverAddress(digest, signature) === this.#address,
          );
        } else {
          const signingKey = this.#signingKey;
          directCheck(signingKey !== undefined);
          signature = signingKey.sign(digest).serialized;
        }
      }
      const body = JSON.stringify({
        deferExec: false,
        postOnly: false,
        order: { ...message, side: legs.side === 0 ? 'BUY' : 'SELL', expiration: '0', signature },
        owner: this.#apiKey,
        orderType: 'GTC',
      });
      return this.#request('POST', body, now);
    } catch (error) {
      if (error instanceof OffStepSizeError) throw error;
      throw Error('Polymarket order signing failed');
    }
  }

  signCancel(venueOrderId: string) {
    if (this.#closed) throw Error('Polymarket adapter closed');
    directCheck(directValidId(venueOrderId));
    return this.#request('DELETE', JSON.stringify({ orderID: venueOrderId }), Date.now());
  }

  parseOrder(
    response: VenueResponse,
    _order?: Readonly<DirectOrder>,
    spec?: MarketExecutionSpec,
  ): OrderResult {
    // The pUSD contracts are verified on Polygon only. Spenders come strictly from this order's
    // signed spec (never shared mutable adapter state); standalone calls with no spec list none.
    if (
      this.#chainId === POLYMARKET_APPROVAL_CONTRACTS.chainId &&
      isDirectMaxPusdRefusal(response)
    ) {
      const exchange = spec === undefined ? undefined : spec.negRisk ? 'neg_risk' : 'ctf';
      throw maxPusdApprovalError(409, buildPolymarketMaxPusdApprovalPrompt({ exchange }));
    }
    const {
      success,
      orderID,
      status: rawStatus,
      takingAmount,
      makingAmount,
      transactionsHashes,
    } = directReceipt(response);
    directCheck(rawStatus == null || typeof rawStatus === 'string');
    const status = rawStatus?.toLowerCase() ?? '';
    const hashes = transactionsHashes ?? [];
    directCheck(Array.isArray(hashes) && hashes.every(directValidId));
    const taken = directQuantity(takingAmount === '' ? 0 : (takingAmount ?? 0));
    const made = directQuantity(makingAmount === '' ? 0 : (makingAmount ?? 0));
    if (success === false || success === undefined) {
      directCheck((success === false && !status) || DIRECT_REJECT_STATUSES.has(status));
      directCheck((orderID == null || orderID === '') && !taken && !made && !hashes.length);
      return { accepted: false };
    }
    directCheck(success === true && directValidId(orderID) && DIRECT_ACCEPTED_STATUSES.has(status));
    const accepted = { accepted: true, venueOrderId: orderID };
    if (!taken && !made) return accepted;
    directCheck(taken && made);
    // An acknowledgement reports totals, not one fill per transaction. The
    // shares leg can equal the cash leg after rounding a tiny fill.
    const size = Math.max(taken, made);
    const price = Math.min(taken, made) / size;
    directCheck(price > 0 && price <= 1);
    const fillId = hashes[0] ?? orderID;
    return { ...accepted, fills: [{ fillId, price, size }] };
  }

  parseCancel(response: VenueResponse) {
    try {
      const { canceled } = directReceipt(response);
      return Array.isArray(canceled) && canceled.length === 1 && directValidId(canceled[0]);
    } catch {
      return false;
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#key.fill(0);
    this.#signingKey = undefined;
    this.#secret.fill(0);
    this.#apiKey = this.#passphrase = '';
    const signer = this.#native;
    this.#native = undefined;
    try {
      if (this.#owned) signer?.close();
    } catch {
      throw Error('Polymarket signer close failed');
    }
  }
}
