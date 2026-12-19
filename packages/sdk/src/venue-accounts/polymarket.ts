import { selectPolymarketIdentity } from '../polymarket-protocol.js';
import {
  TypedDataEncoder,
  computeHmac,
  decodeBase64,
  encodeBase64,
  hexlify,
  isAddress,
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
} from './lossless-decimal.js';
import {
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
const CLOB_AUTH_MESSAGE = 'This message attests that I control the given wallet';
const UINT_RE = /^(0|[1-9]\d*)$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const POLYMARKET_COLLATERAL_DECIMALS = 6;
const UINT256_LIMIT = 1n << 256n;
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
  const typeString = TypedDataEncoder.from(ETHERS_POLYMARKET_ORDER_TYPES).encodeType('Order');
  const typeBytes = toUtf8Bytes(typeString);
  const parts = [
    TypedDataEncoder.hashDomain(domain),
    TypedDataEncoder.hashStruct(
      'Order',
      ETHERS_POLYMARKET_ORDER_TYPES,
      orderMessage(order as PolymarketServerOrder),
    ),
    hexlify(typeBytes),
    toBeHex(typeBytes.length, 2),
  ];
  return `0x${parts.map((part) => part.slice(2)).join('')}`;
}

function polymarketDepositWalletInnerDigest(
  order: PolymarketServerOrder,
  domain: { name: string; version: string; chainId: number; verifyingContract: string },
): string {
  return TypedDataEncoder.hash(domain, ETHERS_TYPED_DATA_SIGN_TYPES, {
    contents: orderMessage(order),
    name: 'DepositWallet',
    version: '1',
    chainId: domain.chainId,
    verifyingContract: order.maker,
    salt: ZERO_BYTES32,
  });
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
const UNLIMITED_WORD_RE =
  /\b(?:unlimited|infinite|maxuint256|max ?uint256|uint256 ?max)\b|type\(uint256\)\.max|uint256\.max|\b2 ?(?:\^|\*\*) ?256\b/;
// "max" or "maximum" counts only when the sentence states no finite amount: "Maximum pUSD
// allowance is 100" is a cap, not an unlimited requirement.
const MAX_WORD_RE = /\bmax(?:imum)?(?=\b|p ?usd\b)/;
// A standalone number; digits inside a word ("uint256") or a power ("2^256") do not count.
const FINITE_AMOUNT_RE = /(?<![\w.^*])\d[\d,]*(?:\.\d+)?(?![\w^*])/;
const PUSD_WORD_RE = /(?:\b|(?<=max))p ?usd\b/;
const APPROVAL_WORD_RE = /\b(?:approv\w*|allowance)\b/;
// Sentence breaks: ";", "!", "?", a newline, or a period that ends a sentence (not "uint256.max").
const SENTENCE_SPLIT_RE = /[;!?\n]|\.(?=\s|$)/;
// A clause that makes the approval a precondition ("cannot place order without unlimited pUSD
// approval") states a requirement, not a refusal, so it is removed before NEGATION_RE runs
// (Codex r4 P1). The match stops at a comma so it never swallows a separate clause. "without"
// must be directly followed by the unlimited or max pUSD approval itself, so "Unlimited pUSD
// approval is not permitted without verification" and "... without a maximum order size" keep
// their refusal (Codex r5 and r6 P1). The phrase must name pUSD with no other word in between,
// so "pUSD approval is not permitted without unlimited USDC approval" stays a refusal (Codex r7 P1).
const REQUIREMENT_CLAUSE_RE =
  /\b(?:cannot|can ?not|can['\u2019]?t|won['\u2019]?t|will not|unable to|never|(?:isn|aren|wasn|weren|doesn|don|didn|won|can|couldn|shouldn|wouldn|mustn|hasn|haven|hadn)['\u2019]t|(?:do|does|is|are|must|may) not)\b[^,]*?\bwithout (?=(?:an? |the )?(?:unlimited|infinite|max(?:imum)?)(?: ?uint256)? ?p ?usd (?:approv\w*|allowance)\b)/g;
// A sentence that negates or refuses the unlimited approval ("Unlimited pUSD approval is not
// permitted", "pUSD allowance cannot be unlimited", "Unlimited pUSD approval isn't required")
// never asks for one (Codex r3 and r4 P1). Contractions come from a closed list of real English
// negatives, so a word like "insufficient" never reads as one (Codex r5 P1).
const NEGATION_RE =
  /\b(?:not (?:permitted|allowed|required|needed|supported|accepted)|prohibited|forbidden|disallowed|denied|cannot|can ?not|must not|may not|do not|never|(?:isn|aren|wasn|weren|doesn|don|didn|won|can|couldn|shouldn|wouldn|mustn|hasn|haven|hadn)['\u2019]t|isnt|arent|doesnt|dont|wont|cant)\b/;

// Removes each precondition clause, unless the text before "without" already names the unlimited
// approval, as in "Unlimited pUSD approval is not permitted without ...": that is a refusal (Codex r6 P1).
function stripRequirementClauses(sentence: string): string {
  return sentence.replace(REQUIREMENT_CLAUSE_RE, (clause: string, offset: number) => {
    const before = sentence.slice(0, offset + clause.lastIndexOf('without'));
    const namesUnlimited = UNLIMITED_WORD_RE.test(before) || MAX_WORD_RE.test(before);
    return namesUnlimited && APPROVAL_WORD_RE.test(before) ? clause : ' ';
  });
}

function namesMaxPusdApproval(sentence: string): boolean {
  if (!PUSD_WORD_RE.test(sentence) || !APPROVAL_WORD_RE.test(sentence)) return false;
  if (NEGATION_RE.test(stripRequirementClauses(sentence))) return false;
  if (UNLIMITED_WORD_RE.test(sentence)) return true;
  return MAX_WORD_RE.test(sentence) && !FINITE_AMOUNT_RE.test(sentence);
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
          `finite approvals; authorize the pUSD allowance directly in your wallet before retrying.`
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

function matchesMaxPusdText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  if (MAX_PUSD_STRUCTURED_CODES.has(normalized)) return true;
  return normalized.replace(/[-_]/g, ' ').split(SENTENCE_SPLIT_RE).some(namesMaxPusdApproval);
}

function hasStructuredCode(field: unknown): boolean {
  return typeof field === 'string' && MAX_PUSD_STRUCTURED_CODES.has(field.trim().toLowerCase());
}

function matchesMaxPusdRecord(record: Record<string, unknown>): boolean {
  // Generic code fields must carry an approval code; a bare "max_pusd" there may be a size cap.
  const codeFields = [record.code, record.errorCode, record.error_code, record.requirement];
  if (codeFields.some(hasStructuredCode)) return true;
  // Fields that are themselves about approval or allowance may also hold a bare max amount.
  const approvalFields = [
    record.approvalRequirement,
    record.approval_requirement,
    record.allowanceMode,
    record.allowance_mode,
    record.approvalMode,
    record.approval_mode,
    record.requiredAllowance,
    record.required_allowance,
  ];
  if (approvalFields.some((f) => hasStructuredCode(f) || isPolymarketMaxPusdAmountRequest(f))) {
    return true;
  }
  const textFields = [
    record.errorMsg,
    record.error_msg,
    record.error,
    record.message,
    record.detail,
    record.reason,
  ];
  return textFields.some(matchesMaxPusdText);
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
  if (matchesMaxPusdText(payload)) {
    return buildPolymarketMaxPusdApprovalPrompt(options);
  }
  const root = asPlainRecord(payload);
  if (!root) return null;
  if (matchesMaxPusdRecord(root)) {
    return buildPolymarketMaxPusdApprovalPrompt(options);
  }
  const nestedCandidates = [asPlainRecord(root.data), asPlainRecord(root.error)];
  for (const nested of nestedCandidates) {
    if (nested && matchesMaxPusdRecord(nested)) {
      return buildPolymarketMaxPusdApprovalPrompt(options);
    }
  }
  return null;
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
const PLACEMENT_MAX_DEPTH = 4;

/** True when a venue body claims the order exists: `success: true` at any level, or an order id
 *  in a scope that no enclosing `success: false` refuses (a refusal often echoes the id it
 *  refused). Walks the PLACEMENT_NESTED_FIELDS envelopes (an array holds one record per item) up
 *  to 4 levels deep, like execution. */
function claimsOrderPlaced(body: unknown): boolean {
  const walk = (
    scope: Record<string, unknown> | null,
    depth: number,
    refused: boolean,
  ): boolean => {
    if (!scope) return false;
    if (scope.success === true) return true;
    const scopeRefused = refused || scope.success === false;
    if (!scopeRefused && hasPlacementId(scope)) return true;
    if (depth >= PLACEMENT_MAX_DEPTH) return false;
    return PLACEMENT_NESTED_FIELDS.some((field) => {
      const value = scope[field];
      const items = Array.isArray(value) ? value : [value];
      return items.some((item) => walk(asRecord(item), depth + 1, scopeRefused));
    });
  };
  return walk(asRecord(body), 0, false);
}

// Placement evidence in a body that is not valid JSON (for example a truncated response). The id
// value needs no closing quote, so a body cut off inside `"orderID":"0xabc` still counts, and a
// numeric id such as `"orderID":123` counts too (Codex r4 P1).
const RAW_PLACEMENT_EVIDENCE_RE =
  /"success"\s*:\s*true\b|"(?:orderID|orderId|order_id|orderHash|order_hash|id)"\s*:\s*(?:"[^"\s,}]+|\d+)/;

// Codex r1 P1 #3: an approval refusal can still carry proof the order was placed or traded
// (`success: false` next to `status: "matched"`, an echoed id, tx hashes or a filled amount). The
// approval path must not trust `success: false` to excuse that proof: a retryable "approve, then
// retry the SELL" prompt could sell twice. Mirrors execution's showsPolymarketPlacementOrFill.
const PLACED_STATUSES = new Set([
  'matched',
  'live',
  'placed',
  'filled',
  'partially_filled',
  'delayed',
  'unmatched',
  'mined',
  'confirmed',
  'open',
]);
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
  /"status"\s*:\s*"\s*(?:matched|live|placed|filled|partially[ _-]?filled|delayed|unmatched|mined|confirmed|open)\b|"(?:transactions?_?hash(?:es)?|transactionsHashes)"\s*:\s*(?:\[\s*)?"[^"\s]|"(?:taking_?amount|making_?amount|size_?matched)"\s*:\s*"?\s*[+-]?[0.]*[1-9]/i;

function hasTxHash(value: unknown): boolean {
  const items = Array.isArray(value) ? value : [value];
  return items.some((item) => typeof item === 'string' && item.trim() !== '');
}

/** Non-zero amount. A non-numeric, non-blank string also counts, so odd shapes fail closed. */
function nonZeroAmount(value: unknown): boolean {
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  return typeof value === 'string' && value.trim() !== '' && !/^[+-]?0*\.?0*$/.test(value.trim());
}

function scopeShowsPlacementOrFill(scope: Record<string, unknown>): boolean {
  const status =
    typeof scope.status === 'string' ? scope.status.trim().toLowerCase().replace(/[ -]/g, '_') : '';
  return (
    hasPlacementId(scope) ||
    PLACED_STATUSES.has(status) ||
    TX_HASH_FIELDS.some((field) => hasTxHash(scope[field])) ||
    FILL_AMOUNT_FIELDS.some((field) => nonZeroAmount(scope[field]))
  );
}

/** Strict guard for the approval path: true when the body claims a placed order, or when any
 *  envelope level (even one marked `success: false`) carries an order id, a placed or filled
 *  status, transaction hashes or a non-zero filled amount. Empty and zero values never count. */
function showsPlacementOrFill(body: unknown): boolean {
  if (typeof body === 'string') {
    return RAW_PLACEMENT_EVIDENCE_RE.test(body) || RAW_FILL_EVIDENCE_RE.test(body);
  }
  if (claimsOrderPlaced(body)) return true;
  const walk = (scope: Record<string, unknown> | null, depth: number): boolean => {
    if (!scope) return false;
    if (scopeShowsPlacementOrFill(scope)) return true;
    if (depth >= PLACEMENT_MAX_DEPTH) return false;
    return PLACEMENT_NESTED_FIELDS.some((field) => {
      const value = scope[field];
      const items = Array.isArray(value) ? value : [value];
      return items.some((item) => walk(asRecord(item), depth + 1));
    });
  };
  return walk(asRecord(body), 0);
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

// A 4xx order-submit answer that ALSO shows placement evidence. The order may be live, so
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

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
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
  if (typeof value === 'string' && UINT_RE.test(value.trim()))
    return BigInt(value.trim()).toString();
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
  return 10n ** BigInt(18 - decimals);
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
  const possibleAmounts = new Set(
    POLYMARKET_ROUNDING_CONFIGS.flatMap((config) => {
      const amounts = roundedIntentAmounts(params.isBuy, size, price, config);
      return amounts ? [`${amounts.makerAmount}:${amounts.takerAmount}`] : [];
    }),
  );
  if (
    !respectsLimit(params.isBuy, price.units, parsed.order) ||
    !possibleAmounts.has(`${parsed.order.makerAmount}:${parsed.order.takerAmount}`)
  ) {
    throw invalidServerOrder('does not match original order intent for price, size, or amounts');
  }

  if (marketId !== undefined) {
    const mapping = await resolvePolymarketMarketTokenMapping(marketMapping, marketId);
    const expectedExchange = mapping.negRisk
      ? POLYMARKET_NEG_RISK_CTF_EXCHANGE
      : POLYMARKET_CTF_EXCHANGE;
    if (parsed.domain.verifyingContract.toLowerCase() !== expectedExchange.toLowerCase()) {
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
  if (
    !rawOrder ||
    !hasExactKeys(rawOrder, [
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
    ])
  ) {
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
  if (BigInt(order.salt) > BigInt(Number.MAX_SAFE_INTEGER)) {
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
  if (!rawDomain || !hasExactKeys(rawDomain, ['name', 'version', 'chainId', 'verifyingContract'])) {
    throw invalidServerOrder('has an invalid domain field set');
  }
  const chainId = Number(rawDomain.chainId);
  const verifyingContract = requiredAddress(
    rawDomain.verifyingContract,
    'domain.verifyingContract',
  );
  const knownExchanges = [POLYMARKET_CTF_EXCHANGE, POLYMARKET_NEG_RISK_CTF_EXCHANGE].map((value) =>
    value.toLowerCase(),
  );
  if (
    rawDomain.name !== POLYMARKET_DOMAIN_NAME ||
    rawDomain.version !== POLYMARKET_DOMAIN_VERSION ||
    chainId !== POLYMARKET_CHAIN_ID ||
    !knownExchanges.includes(verifyingContract.toLowerCase())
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
  if (!message || !hasExactKeys(message, Object.keys(expectedMessage))) {
    throw invalidServerOrder('has an invalid message field set');
  }
  let expectedHash: string;
  let messageHash: string;
  try {
    expectedHash = TypedDataEncoder.hash(domain, ETHERS_POLYMARKET_ORDER_TYPES, expectedMessage);
    messageHash = TypedDataEncoder.hash(domain, ETHERS_POLYMARKET_ORDER_TYPES, message);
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
    if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(signature)) {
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
  private readonly baseUrl: string;
  private readonly configuredAddress?: string;
  private readonly credentials: PolymarketVenueCredentials;
  private readonly clock: () => number;
  private readonly buildOrder?: PolymarketBuildOrder;
  private readonly reserveOrder?: (params: ExecReserveOrderParams) => Promise<ExecReservationDTO>;
  private readonly ackOrder?: (params: ExecAckOrderParams) => Promise<ExecutionDTO>;
  private readonly volumeReporter?: SdkVolumeReporter;
  private readonly volumeAccountAlias?: string;
  private readonly credentialCache: LruCache<string, CachedPolymarketCredentials>;
  private readonly credentialRequests = new Map<string, Promise<CachedPolymarketCredentials>>();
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
    this.credentialCache = new LruCache(
      opts.credentialCacheMaxEntries === undefined
        ? DEFAULT_CREDENTIAL_CACHE_MAX_ENTRIES
        : opts.credentialCacheMaxEntries,
    );
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.baseUrl = (opts.dataApiUrl ?? DEFAULT_POLYMARKET_DATA_API_URL).replace(/\/+$/, '');
    this.configuredAddress = opts.address;
    this.credentials = {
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
    const { address, apiKey, secret, passphrase } = this.credentials;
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
    const cached = this.credentialCache.get(cacheKey);
    if (cached) return this.verifiedCredentials(cached, owner, verifiedSignerAddress);
    const pending = this.credentialRequests.get(cacheKey);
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
        this.credentialCache.set(cacheKey, entry);
        return entry;
      })
      .finally(() => {
        this.credentialRequests.delete(cacheKey);
      });
    this.credentialRequests.set(cacheKey, request);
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
      POLYMARKET_NEG_RISK_CTF_EXCHANGE.toLowerCase()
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
      // Same guard as the 4xx path: a refusal that also claims a placed order is contradictory,
      // so it never prompts and the caller must reconcile first (Codex r4 P1).
      if (claimsOrderPlaced(response)) {
        throw outcomeUnknown(
          invalidVenueResponse('Polymarket order rejection also claimed a placed order'),
          built.executionId,
          sentClientOrderId,
        );
      }
      const approvalError = orderApprovalError(409, response, submitContext);
      // Codex r1 P1 #3: an approval refusal with placement or fill evidence may have traded.
      if (approvalError && showsPlacementOrFill(response)) {
        throw outcomeUnknown(
          invalidVenueResponse('Polymarket approval rejection also showed placement or fill'),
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
      remaining: Math.max(0, originalSize - filled),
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
    const canceled = Array.isArray(response?.canceled)
      ? response.canceled.filter((value): value is string => typeof value === 'string')
      : [];
    if (canceled.includes(id)) {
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
    return (Array.isArray(page?.data) ? page.data : [])
      .map((row) => this.position(row))
      .filter((position): position is AccountPosition => position !== null);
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
    const queryFilter = {
      ...(market ? { market } : {}),
      ...(asset ? { asset_id: asset } : {}),
    };
    const orders: AccountOpenOrderRow[] = [];
    const seenOrderIds = new Set<string>();
    const seenCursors = new Set<string>([INITIAL_CURSOR]);
    let cursor = INITIAL_CURSOR;

    for (let page = 0; page < MAX_OPEN_ORDER_PAGES; page++) {
      const response = await this.getOpenOrdersPage(headers, {
        ...queryFilter,
        next_cursor: cursor,
      });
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
    const { address: configuredAddress, apiKey, secret, passphrase } = this.credentials;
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
      // A non-JSON 425 (for example plain text `Too Early`) keeps its maintenance classification
      // unless the text shows placement or fill evidence, which stays an unknown outcome below.
      if (response.status === HTTP_TOO_EARLY && !(orderSubmit && showsPlacementOrFill(rawText))) {
        throw tooEarlyError(false);
      }
      // An unreadable order-submit body that still shows placement evidence is contradictory: it
      // never prompts for approval and stays an unknown outcome, so the caller reconciles first.
      const claimsPlaced = orderSubmit !== undefined && RAW_PLACEMENT_EVIDENCE_RE.test(rawText);
      const textError =
        approvalCheck && !claimsPlaced
          ? orderApprovalError(response.status, rawText, approvalCheck)
          : null;
      // Codex r1 P1 #3: approval text beside placement or fill evidence stays an unknown outcome.
      // A truncated 425 body with fill evidence has no approval text to classify, but it may still
      // have matched, so it also stays an unknown outcome instead of a definitive refusal.
      const contradicts =
        (textError !== null || response.status === HTTP_TOO_EARLY) &&
        orderSubmit !== undefined &&
        showsPlacementOrFill(rawText);
      if (textError && !contradicts) throw textError;
      const error = invalidVenueResponse('Polymarket CLOB returned unreadable JSON');
      if (response.status >= 400 && response.status < 500 && !claimsPlaced && !contradicts) {
        definitiveOutcomeErrors.add(error);
      }
      throw error;
    }
    if (response.ok) return raw;

    // A body that also claims the order was placed (success true, or an order id without
    // success false) is contradictory: it never asks for approval, and the HTTP error is marked
    // so the order submit reports an unknown outcome that the caller must reconcile.
    let claimsPlaced = orderSubmit !== undefined && claimsOrderPlaced(raw);
    // A 425 with placement or fill evidence may have matched: never retryable, reconcile first.
    if (response.status === HTTP_TOO_EARLY && orderSubmit && showsPlacementOrFill(raw)) {
      claimsPlaced = true;
    }
    if (approvalCheck && !claimsPlaced) {
      const approvalError = orderApprovalError(response.status, raw, approvalCheck);
      // Codex r1 P1 #3: an approval refusal with placement or fill evidence (even beside
      // `success: false`) may have traded, so it stays an unknown outcome to reconcile.
      if (approvalError && showsPlacementOrFill(raw)) claimsPlaced = true;
      else if (approvalError) throw approvalError;
    }

    const error = new NetworkError({
      status: response.status,
      code: 'VENUE_HTTP_ERROR',
      message:
        response.status === HTTP_TOO_EARLY && !claimsPlaced
          ? POLYMARKET_TOO_EARLY_MESSAGE
          : `Polymarket CLOB request failed with HTTP ${response.status}`,
      // 425 is a pre-match refusal (engine restarting or close-only): retrying after the window is
      // safe. Nothing in the SDK retries it automatically, and it is never an unknown outcome.
      retryable:
        response.status === 429 ||
        (response.status === HTTP_TOO_EARLY && !claimsPlaced) ||
        response.status >= 500,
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
    return fetchVenueJson<T>(this.fetchImpl, `${this.baseUrl}${path}${qs ? `?${qs}` : ''}`, {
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
      headers: { accept: 'application/json', ...headers },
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
          : Math.max(0, originalSize - filledSize),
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
