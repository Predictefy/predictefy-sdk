// limitless.ts — client-side Limitless owner reads and Base CTF trading. Scoped-token HMAC and
// EIP-712 signing happen in this process; credentials and signed requests go venue-direct to
// api.limitless.exchange only and never reach a Predictefy origin.
//
// Geo note: this path runs on the caller's own machine and calls Limitless directly, so Limitless
// applies its own venue-edge geo policy (incl. US restrictions) to the CALLER's IP. This path adds
// no geo logic of its own.
//
// Scope: only the on-chain-verified v3 SIMPLE-market CTF Exchange domain is armed
// (0x05c748…f923fa5, name "Limitless CTF Exchange", version "1", chainId 8453). A market whose
// venue.exchange is not that address (v1/v2, neg-risk, or venueless) throws NotSupportedError — we
// never guess a signing domain. feeRateBps follows the execution lane: COLLATERAL and fee-disabled
// markets sign 0 and refuse any other value. Fee-enabled markets sign the caller's feeRateBps, or
// else the owner's effective profile rate, and refuse to sign when neither is available.
// https://docs.limitless.exchange/api-reference/trading/create-order#fee-rate
import { createHmac } from 'node:crypto';
import {
  Signature,
  SigningKey,
  TypedDataEncoder,
  Wallet,
  computeAddress,
  concat,
  getAddress,
  isAddress,
  keccak256,
  recoverAddress,
} from 'ethers';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import { validId } from '../direct-transport/wal-state.js';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  record as directRecord,
  refusableReceipt as directRefusableReceipt,
  type NativeAddon,
} from '../direct-transport/adapters/shared.js';
import { compareScaled, toScaledDecimal } from '../direct/scaled-decimal.js';
import { NetworkError, NotSupportedError, PredictefyError, ValidationError } from '../errors.js';
import { normalizeLimitlessOpenOrders } from '../account/normalize-limitless.js';
import type { AccountOpenOrderRow } from '../account/types.js';
import type {
  LimitlessCreateOrderParams,
  LimitlessOrder,
  LimitlessRawOrder,
  LimitlessVenueCredentials,
} from './types.js';
import { fetchVenueJson, orderWrite, resolveFetch } from './shared.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

/** Base mainnet. The only chain the armed Limitless CTF Exchange domain covers. */
export const LIMITLESS_BASE_CHAIN_ID = 8453;
/** On-chain-verified v3 SIMPLE-market CTF Exchange (EIP-5267-confirmed domain verifyingContract). */
export const LIMITLESS_V3_SIMPLE_EXCHANGE = '0x05c748E2f4DcDe0ec9Fa8DDc40DE6b867f923fa5';
/**
 * Verified Base (chain 8453) USDC approval contracts for Limitless:
 * standard and NegRisk CTF exchanges (venue.exchange) plus standard and NegRisk
 * collateral fee modules (venue.feeModule for non-postOnly orders on fee-enabled markets).
 */
export const LIMITLESS_APPROVAL_CONTRACTS = {
  chainId: LIMITLESS_BASE_CHAIN_ID,
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  exchange: LIMITLESS_V3_SIMPLE_EXCHANGE,
  negRiskExchange: '0xe3E00BA3a9888d1DE4834269f62ac008b4BB5C47',
  feeModule: '0x7B6ffe5bA8B5ec7afB0AaBaE629D12dA5bC62565',
  negRiskFeeModule: '0x01b7dF643247B377D5c39FcC40b9c28B4A827524',
} as const;
/** Verified Base USDC spenders accepted by buildApprovalTx for Limitless. */
export const LIMITLESS_KNOWN_SPENDERS = [
  LIMITLESS_APPROVAL_CONTRACTS.exchange,
  LIMITLESS_APPROVAL_CONTRACTS.negRiskExchange,
  LIMITLESS_APPROVAL_CONTRACTS.feeModule,
  LIMITLESS_APPROVAL_CONTRACTS.negRiskFeeModule,
] as const;

const DEFAULT_LIMITLESS_BASE_URL = 'https://api.limitless.exchange';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const TOKEN_ATOM = 1_000_000; // USDC + share atom scale on Base (6 decimals).
const ATOM_BIG = BigInt(TOKEN_ATOM);
const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const LIMITLESS_V3_SIMPLE_EXCHANGE_LOWER = LIMITLESS_V3_SIMPLE_EXCHANGE.toLowerCase();
const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const TOKEN_ID_RE = /^\d+$/;
const SURROGATE_RE = /\p{Cs}/u;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const API_KEY_RE = /^[!-~]{1,256}$/;
const MAX_SCOPED_SECRET_LEN = 1024;
const CLOSED_STATUSES_QUERY = '?statuses=MATCHED&statuses=CANCELED&statuses=UNMATCHED';
const ALL_STATUSES_QUERY = '?statuses=LIVE&statuses=MATCHED&statuses=CANCELED&statuses=UNMATCHED';
/** The venue's cancel reply holds only one of these messages, with no order id. */
const CANCELED_MESSAGES = new Set<unknown>([
  'Order canceled successfully',
  'Delayed order canceled successfully',
]);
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

const orderTypes = {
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
};
const orderDomain = {
  name: 'Limitless CTF Exchange',
  version: '1',
  chainId: LIMITLESS_BASE_CHAIN_ID,
  verifyingContract: LIMITLESS_V3_SIMPLE_EXCHANGE,
};
const ORDER_DOMAIN_HASH = TypedDataEncoder.hashDomain(orderDomain);
const ORDER_ENCODER = TypedDataEncoder.from(orderTypes);

function hashLimitlessOrder(message: Record<string, unknown>): string {
  return keccak256(concat(['0x1901', ORDER_DOMAIN_HASH, ORDER_ENCODER.hash(message)]));
}

interface LimitlessOrderBuildArgs {
  owner: string;
  tokenId: string;
  side: 'buy' | 'sell';
  amount: number;
  price: number;
  feeRateBps: number;
  salt: number;
  expiration: number;
}

interface LimitlessMarketResponse {
  slug?: string;
  tradeType?: string;
  marketType?: string;
  status?: string;
  expired?: boolean;
  venue?: {
    exchange?: string;
    adapter?: string | null;
    feeModuleType?: string | null;
  };
  metadata?: { fee?: boolean };
  tokens?: { yes?: string; no?: string };
}

interface LimitlessProfileResponse {
  id?: number;
  effectiveFeeRateBps?: number | null;
  feeRateBps?: number;
}

type LimitlessOutcomeSelector =
  | { kind: 'side'; side: 'yes' | 'no' }
  | { kind: 'tokenId'; tokenId: string };

interface LimitlessResponseOrder {
  id?: string | number;
  status?: string;
  signature?: string;
  maker?: string;
  tokenId?: string | number;
  side?: string | number;
}

// The venue may nest the order under `order` or return it at the top level; support both shapes.
interface LimitlessPlaceResponse extends LimitlessResponseOrder {
  order?: LimitlessResponseOrder;
}

interface LimitlessOwnerOrdersResponse {
  orders?: Array<Record<string, unknown>>;
}

type LimitlessTradingAuth =
  | {
      kind: 'scoped';
      scopedApiKey: string;
      scopedApiSecret: string;
    }
  | {
      kind: 'legacy';
      apiKey: string;
    };

type LimitlessResolvedCredentials = {
  privateKey?: string;
  walletAddress?: string;
  auth: LimitlessTradingAuth;
};

type LimitlessSigningCredentials = {
  privateKey: string;
  walletAddress?: string;
  auth: LimitlessTradingAuth;
};

type LimitlessScopedCredentials = LimitlessVenueCredentials & {
  scopedApiKey: string;
  scopedApiSecret: string;
};

function buildLimitlessRequestHeadersWithSecretBuf(
  scopedApiKey: string,
  secretBuf: Buffer,
  method: string,
  path: string,
  body = '',
  clock: () => number = Date.now,
): Record<string, string> {
  const timestamp = new Date(clock()).toISOString();
  const upperMethod = method.toUpperCase();
  const canonical = `${timestamp}\n${upperMethod}\n${path}\n${body}`;
  const signature = createHmac('sha256', secretBuf).update(canonical).digest('base64');
  return {
    'lmts-api-key': scopedApiKey,
    'lmts-timestamp': timestamp,
    'lmts-signature': signature,
  };
}

/** Build scoped-token HMAC headers locally; the secret itself is never put on the wire. */
export function buildLimitlessRequestHeaders(args: {
  credentials: Pick<LimitlessScopedCredentials, 'scopedApiKey' | 'scopedApiSecret'>;
  method: string;
  path: string;
  body?: string;
  clock?: () => number;
}): Record<string, string> {
  return buildLimitlessRequestHeadersWithSecretBuf(
    args.credentials.scopedApiKey,
    Buffer.from(args.credentials.scopedApiSecret, 'base64'),
    args.method,
    args.path,
    args.body ?? '',
    args.clock ?? Date.now,
  );
}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange: 'Limitless',
  });
}

function unsupported(verb: string, reason: string): NotSupportedError {
  return new NotSupportedError({
    status: 501,
    code: 'NOT_SUPPORTED',
    message: `Limitless ${verb} is not supported: ${reason}`,
    retryable: false,
    exchange: 'Limitless',
  });
}

function invalidResponse(message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'INVALID_RESPONSE',
    message,
    retryable: false,
    exchange: 'Limitless',
  });
}

function normalizePrivateKey(privateKey: string): string {
  return privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`;
}

function checkedAddress(value: string, label: string): string {
  if (!isAddress(value)) throw validation(`Limitless ${label} must be a valid EVM address`);
  return getAddress(value);
}

/** Exact share atom count; rejects (never clamps) amounts finer than the venue's 1e-6 resolution. */
function shareAtoms(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw validation('Limitless order amount (shares) must be greater than 0');
  }
  const scaled = amount * TOKEN_ATOM;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || rounded / TOKEN_ATOM !== amount) {
    throw validation('Limitless order amount must use at most 6 decimal places');
  }
  return BigInt(rounded);
}

/** Price in USDC millionths; rejects (never clamps) prices finer than 6 decimals or outside (0,1). */
function priceAtoms(price: number): bigint {
  if (!Number.isFinite(price) || price <= 0 || price >= 1) {
    throw validation('Limitless limit price must be greater than 0 and less than 1');
  }
  const scaled = price * TOKEN_ATOM;
  const rounded = Math.round(scaled);
  if (rounded / TOKEN_ATOM !== price) {
    throw validation('Limitless limit price must use at most 6 decimal places');
  }
  return BigInt(rounded);
}

function toSafeNumber(atoms: bigint, label: string): number {
  if (atoms <= 0n) throw validation(`Limitless ${label} must be positive`);
  if (atoms > MAX_SAFE_INT_BIG) throw validation(`Limitless ${label} exceeds range`);
  return Number(atoms);
}

function parseFeeRateBps(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000
    ? value
    : undefined;
}

/** Whether the order must carry the owner's fee rate; false means the venue requires exactly 0. */
function marketRequiresOwnerFee(market: LimitlessMarketResponse): boolean {
  const fee = market.metadata?.fee;
  if (typeof fee !== 'boolean') {
    // Fail closed: we cannot know which feeRateBps the venue will accept.
    throw validation('Limitless market fee mode could not be determined');
  }
  return fee && market.venue?.feeModuleType !== 'COLLATERAL';
}

function parseLimitlessOutcomeSelector(outcomeId: string, slug: string): LimitlessOutcomeSelector {
  if (typeof outcomeId !== 'string') {
    throw validation('Limitless outcomeId must be a non-empty string');
  }
  const trimmed = outcomeId.trim();
  if (!trimmed) {
    throw validation('Limitless outcomeId is required');
  }
  if (TOKEN_ID_RE.test(trimmed)) {
    return { kind: 'tokenId', tokenId: trimmed };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'yes' || lower === 'no') {
    return { kind: 'side', side: lower };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx !== -1) {
    const prefix = trimmed.slice(0, colonIdx);
    const suffix = trimmed.slice(colonIdx + 1).toLowerCase();
    if (!prefix || (suffix !== 'yes' && suffix !== 'no')) {
      throw validation(
        'Limitless outcomeId must be a market CTF token id, "yes"/"no", or "<marketId>:yes"/"<marketId>:no"',
      );
    }
    if (prefix !== slug) {
      throw validation(
        `Limitless outcomeId market slug "${prefix}" does not match marketId "${slug}"`,
      );
    }
    return { kind: 'side', side: suffix };
  }
  throw validation(
    'Limitless outcomeId must be a market CTF token id, "yes"/"no", or "<marketId>:yes"/"<marketId>:no"',
  );
}

function resolveLimitlessTokenId(
  selector: LimitlessOutcomeSelector,
  market: { slug?: string; tokens: { yes: string; no: string } },
  slug: string,
): string {
  const { tokens } = market;
  if (selector.kind === 'side') {
    // A side names no token itself, so the response must prove which market its tokens belong to.
    if (market.slug !== slug) {
      throw invalidResponse('Limitless market response did not confirm the requested market slug');
    }
    return selector.side === 'yes' ? tokens.yes : tokens.no;
  }
  if (selector.tokenId !== tokens.yes && selector.tokenId !== tokens.no) {
    throw validation('Limitless outcomeId is not a token of the requested market');
  }
  return selector.tokenId;
}

function normalizeStatus(status: unknown): LimitlessOrder['status'] {
  switch (String(status ?? '').toUpperCase()) {
    case 'MATCHED':
    case 'FILLED':
      return 'filled';
    case 'CANCELLED':
    case 'CANCELED':
      return 'canceled';
    case 'REJECTED':
      return 'rejected';
    case 'PENDING':
      return 'pending';
    default:
      return 'open';
  }
}

function normalizeSide(side: unknown): 0 | 1 | undefined {
  if (side === 0 || side === '0' || String(side).toUpperCase() === 'BUY') return 0;
  if (side === 1 || side === '1' || String(side).toUpperCase() === 'SELL') return 1;
  return undefined;
}

/** EIP-712 message (uint256 fields as strings ethers coerces); `price` is unsigned and excluded. */
function orderMessage(order: LimitlessRawOrder): Record<string, unknown> {
  return {
    salt: String(order.salt),
    maker: order.maker,
    signer: order.signer,
    taker: order.taker,
    tokenId: order.tokenId,
    makerAmount: String(order.makerAmount),
    takerAmount: String(order.takerAmount),
    expiration: order.expiration,
    nonce: String(order.nonce),
    feeRateBps: String(order.feeRateBps),
    side: order.side,
    signatureType: order.signatureType,
  };
}

/**
 * Build the exact Limitless CTF EOA order (maker == signer, signatureType 0) without signing or I/O.
 * BUY: makerAmount = USDC in (price×shares), takerAmount = shares out. SELL: the mirror. The USDC leg
 * rounds down for buys and up for sells so the signed ratio stays within the limit.
 */
export function buildLimitlessOrder(args: LimitlessOrderBuildArgs): LimitlessRawOrder {
  const owner = checkedAddress(args.owner, 'trader');
  if (!TOKEN_ID_RE.test(args.tokenId)) {
    throw validation('Limitless outcomeId must be a decimal CTF token id');
  }
  if (args.side !== 'buy' && args.side !== 'sell') {
    throw validation('Limitless side must be "buy" or "sell"');
  }
  if (!Number.isSafeInteger(args.feeRateBps) || args.feeRateBps < 0 || args.feeRateBps > 1_000) {
    throw validation('Limitless feeRateBps must be an integer from 0 through 1000');
  }
  if (!Number.isSafeInteger(args.salt) || args.salt <= 0) {
    throw validation('Limitless salt must be a positive safe integer');
  }
  if (!Number.isSafeInteger(args.expiration) || args.expiration < 0) {
    throw validation('Limitless expiration must be a non-negative unix-seconds integer');
  }

  const shares = shareAtoms(args.amount);
  const isBuy = args.side === 'buy';
  const usdc = (priceAtoms(args.price) * shares + (isBuy ? 0n : ATOM_BIG - 1n)) / ATOM_BIG;
  return {
    salt: args.salt,
    maker: owner,
    signer: owner,
    taker: ZERO_ADDRESS,
    tokenId: args.tokenId,
    makerAmount: toSafeNumber(isBuy ? usdc : shares, 'makerAmount'),
    takerAmount: toSafeNumber(isBuy ? shares : usdc, 'takerAmount'),
    expiration: String(args.expiration),
    nonce: 0,
    feeRateBps: args.feeRateBps,
    side: isBuy ? 0 : 1,
    signatureType: 0,
  };
}

function signLimitlessOrderWithWallet(
  wallet: Wallet,
  order: LimitlessRawOrder,
): { orderHash: string; signature: string } {
  if (
    (order.side !== 0 && order.side !== 1) ||
    !Number.isSafeInteger(order.makerAmount) ||
    order.makerAmount <= 0 ||
    !Number.isSafeInteger(order.takerAmount) ||
    order.takerAmount <= 0
  ) {
    throw validation('Limitless requires a valid side and positive integer amounts');
  }
  if (wallet.address !== checkedAddress(order.maker, 'maker')) {
    throw validation('Limitless order maker does not match the signing private key');
  }
  const message = orderMessage(order);
  const orderHash = hashLimitlessOrder(message);
  return {
    orderHash,
    signature: wallet.signingKey.sign(orderHash).serialized,
  };
}

/** Sign the verified v3 simple Limitless CTF Exchange domain locally; returns hash + EOA signature. */
export async function signLimitlessOrder(
  privateKey: string,
  order: LimitlessRawOrder,
): Promise<{ orderHash: string; signature: string }> {
  if (
    (order.side !== 0 && order.side !== 1) ||
    !Number.isSafeInteger(order.makerAmount) ||
    order.makerAmount <= 0 ||
    !Number.isSafeInteger(order.takerAmount) ||
    order.takerAmount <= 0
  ) {
    throw validation('Limitless requires a valid side and positive integer amounts');
  }
  let wallet: Wallet;
  try {
    wallet = new Wallet(normalizePrivateKey(privateKey));
  } catch {
    throw validation('Limitless privateKey is invalid');
  }
  return signLimitlessOrderWithWallet(wallet, order);
}

/** Client-side signer and venue-direct REST client for Limitless's Base CTF order book. */
export class LimitlessAccountClient {
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: LimitlessVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  private readonly clock: () => number;
  private readonly salt: () => number;
  private readonly profileByAddress = new Map<string, { id: number; feeRateBps?: number }>();
  #wallet?: Wallet;
  #cachedPrivateKey?: string;
  #scopedSecretBuf?: Buffer;
  #cachedScopedSecret?: string;

  constructor(
    opts: {
      credentials?: LimitlessVenueCredentials;
      fetchImpl?: typeof fetch;
      baseUrl?: string;
      clock?: () => number;
      salt?: () => number;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
    } = {},
  ) {
    this.volume = new VenueVolumeSink('limitless', opts);
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.#baseUrl = (opts.baseUrl ?? DEFAULT_LIMITLESS_BASE_URL).replace(/\/+$/, '');
    this.clock = opts.clock ?? Date.now;
    // Salt only needs uniqueness, not secrecy; ported from the vendored delegated flow's formula.
    this.salt = opts.salt ?? (() => Date.now() * 1000 + Math.floor(Math.random() * 1000));
  }

  /** Build, sign, and submit a normalized GTC limit order directly to Limitless. */
  async createOrder(
    params: LimitlessCreateOrderParams & { feeRateBps?: number },
  ): Promise<LimitlessOrder> {
    if (params.type !== 'limit') {
      throw unsupported(
        'market orders',
        'the market-order shape has no safe limit price; use type:"limit" with a price',
      );
    }
    if (params.side !== 'buy' && params.side !== 'sell') {
      throw validation('Limitless side must be "buy" or "sell"');
    }
    if (params.price === undefined) throw validation('Limitless limit orders require a price');
    if (params.feeRateBps !== undefined && parseFeeRateBps(params.feeRateBps) === undefined) {
      throw validation('Limitless feeRateBps must be an integer from 0 through 1000');
    }

    const credentials = this.requireCredentials();
    const wallet = this.requireWallet(credentials);
    const slug = this.checkedSlug(params.marketId);
    const outcomeSelector = parseLimitlessOutcomeSelector(params.outcomeId, slug);
    const market = await this.loadSimpleMarket(slug, credentials.auth);
    const tokenId = resolveLimitlessTokenId(outcomeSelector, market, slug);
    if (!market.ownerFeeRequired && params.feeRateBps !== undefined && params.feeRateBps !== 0) {
      throw validation('feeRateBps must be 0 on this Limitless market');
    }
    const profile = await this.resolveProfile(wallet.address, credentials.auth);
    const feeRateBps = market.ownerFeeRequired ? (params.feeRateBps ?? profile.feeRateBps) : 0;
    if (feeRateBps === undefined) {
      throw validation(
        'feeRateBps is required on a fee-enabled Limitless market: pass the account effectiveFeeRateBps',
      );
    }

    const order = buildLimitlessOrder({
      owner: wallet.address,
      tokenId,
      side: params.side,
      amount: params.amount,
      price: params.price,
      feeRateBps,
      salt: params.salt ?? this.salt(),
      expiration: params.expiration ?? 0,
    });
    const signed = signLimitlessOrderWithWallet(wallet, order);
    const price = Math.round(params.price * TOKEN_ATOM) / TOKEN_ATOM; // 6dp reference (unsigned)
    const body = {
      order: { ...order, price, signature: signed.signature },
      orderType: 'GTC',
      marketSlug: slug,
      ownerId: profile.id,
    };
    const rawBody = JSON.stringify(body);
    const write = fetchVenueJson<LimitlessPlaceResponse>(
      this.fetchImpl,
      `${this.#baseUrl}/orders`,
      {
        method: 'POST',
        headers: this.tradingHeaders(credentials.auth, 'POST', '/orders', rawBody),
        body: rawBody,
        // Never replay a signed order to another origin.
        redirect: 'error',
      },
    );
    const raw = await orderWrite(write, `check your orders on market ${slug}`);
    const confirmed = this.confirmPlaced(raw, order, signed.signature);
    // 2026-12-02: one placed observation after the venue accepts; never changes this result.
    this.volume.placed({
      instrumentId: params.marketId,
      outcomeId: tokenId,
      orderId: String(confirmed.id),
      quantity: sdkVolumeAmount(params.amount, 'share'),
      limitPrice: sdkVolumeAmount(price, 'USDC/share', 'USDC'),
      side: params.side,
      orderType: 'limit',
      timeInForce: 'GTC',
    });
    return {
      id: confirmed.id,
      marketId: params.marketId,
      outcomeId: tokenId,
      side: params.side,
      type: 'limit',
      price,
      amount: params.amount,
      status: confirmed.status,
      filled: 0,
      remaining: params.amount,
      timestamp: this.clock(),
      txHash: null,
      chain: 'base',
    };
  }

  /** Cancel an open order by id through Limitless (DELETE /orders/:id). */
  async cancelOrder(orderId: string): Promise<LimitlessOrder> {
    const credentials = this.requireCredentials({ requirePrivateKey: false });
    if (typeof credentials.privateKey === 'string' && credentials.privateKey.trim().length > 0) {
      this.requireWallet({
        privateKey: credentials.privateKey,
        walletAddress: credentials.walletAddress,
      });
    }
    const id = orderId?.trim();
    if (!id) throw validation('Limitless cancelOrder requires an order id');
    if (id === '.' || id === '..') {
      throw validation('Limitless cancelOrder requires a valid order id');
    }
    const cancelPath = `/orders/${encodeURIComponent(id)}`;
    const raw = await fetchVenueJson<LimitlessPlaceResponse | undefined>(
      this.fetchImpl,
      `${this.#baseUrl}${cancelPath}`,
      {
        method: 'DELETE',
        headers: this.tradingHeaders(credentials.auth, 'DELETE', cancelPath, ''),
        redirect: 'error',
      },
    );
    // Confirm the venue acted on the id we asked to cancel before reporting success.
    const echoed = raw?.order?.id ?? raw?.id;
    if (echoed !== undefined && echoed !== null && String(echoed) !== id) {
      throw invalidResponse('Limitless cancel response references a different order');
    }
    const statusText = raw?.order?.status ?? raw?.status;
    if (statusText !== undefined && normalizeStatus(statusText) !== 'canceled') {
      throw invalidResponse('Limitless cancel response did not confirm the cancellation');
    }
    // 2026-12-02: report the observed state after the venue confirms the cancel.
    this.volume.state({
      orderId: id,
      orderState: 'cancelled',
      instrumentId: null,
      outcomeId: null,
    });
    return {
      id,
      marketId: 'unknown',
      outcomeId: 'unknown',
      side: 'buy',
      type: 'limit',
      price: 0,
      amount: 0,
      status: 'canceled',
      filled: 0,
      remaining: 0,
      timestamp: this.clock(),
      txHash: null,
      chain: 'base',
    };
  }

  async buildOrder(_params: LimitlessCreateOrderParams): Promise<never> {
    throw unsupported('buildOrder', 'createOrder signs and submits atomically in-process');
  }

  async submitOrder(_built: unknown): Promise<never> {
    throw unsupported('submitOrder', 'detached signed artifacts are intentionally not exposed');
  }

  async fetchOrder(_orderId: string): Promise<never> {
    throw unsupported(
      'fetchOrder',
      'Limitless documents owner orders as a per-market list, not a by-id REST read',
    );
  }

  /** Fetch the caller's live orders for one market; Limitless has no global owner-orders REST list. */
  async fetchOpenOrders(marketId?: string): Promise<AccountOpenOrderRow[]> {
    return this.fetchMarketOrders(marketId, '');
  }

  /** Fetch terminal orders for one market. The REST API cannot list them across every market. */
  async fetchClosedOrders(marketId?: string): Promise<AccountOpenOrderRow[]> {
    return this.fetchMarketOrders(marketId, CLOSED_STATUSES_QUERY);
  }

  /** Fetch all documented statuses for one market. A missing slug remains honestly unsupported. */
  async fetchAllOrders(marketId?: string): Promise<AccountOpenOrderRow[]> {
    return this.fetchMarketOrders(marketId, ALL_STATUSES_QUERY);
  }

  /** Fetch the caller's unpaginated portfolio trades with scoped HMAC credentials. */
  async fetchMyTrades(): Promise<unknown[]> {
    return this.read<unknown[]>('/portfolio/trades');
  }

  /** Fetch the caller's complete portfolio positions with scoped HMAC credentials. */
  async fetchPositions(): Promise<Record<string, unknown>> {
    return this.read<Record<string, unknown>>('/portfolio/positions');
  }

  async fetchBalance(): Promise<never> {
    throw unsupported(
      'fetchBalance',
      'Limitless does not document a spendable cash balance endpoint for this owner path',
    );
  }

  /** Whether this SDK instance can use the scoped-token owner-read path. */
  isConfigured(): boolean {
    const key = this.#credentials?.scopedApiKey;
    const secret = this.#credentials?.scopedApiSecret;
    return Boolean(
      typeof key === 'string' &&
      key.trim().length > 0 &&
      typeof secret === 'string' &&
      secret.trim().length > 0,
    );
  }

  private resolveScopedSecretBuf(currentSecret: string): Buffer {
    if (this.#cachedScopedSecret === currentSecret && this.#scopedSecretBuf !== undefined) {
      return this.#scopedSecretBuf;
    }
    if (
      typeof currentSecret !== 'string' ||
      currentSecret.length === 0 ||
      currentSecret.length > MAX_SCOPED_SECRET_LEN ||
      currentSecret.length % 4 !== 0 ||
      !BASE64_RE.test(currentSecret)
    ) {
      throw validation('Limitless scopedApiSecret must be a valid non-empty base64 string');
    }
    const decoded = Buffer.from(currentSecret, 'base64');
    if (decoded.length === 0 || decoded.toString('base64') !== currentSecret) {
      decoded.fill(0);
      throw validation('Limitless scopedApiSecret must be a valid non-empty base64 string');
    }
    this.#scopedSecretBuf?.fill(0);
    this.#scopedSecretBuf = decoded;
    this.#cachedScopedSecret = currentSecret;
    return decoded;
  }

  private tradingHeaders(
    auth: LimitlessTradingAuth,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body = '',
  ): Record<string, string> {
    const baseHeaders: Record<string, string> = {
      accept: 'application/json',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    };
    if (auth.kind === 'scoped') {
      const secretBuf = this.resolveScopedSecretBuf(auth.scopedApiSecret);
      return {
        ...baseHeaders,
        ...buildLimitlessRequestHeadersWithSecretBuf(
          auth.scopedApiKey,
          secretBuf,
          method,
          path,
          body,
          this.clock,
        ),
      };
    }
    return {
      ...baseHeaders,
      'x-api-key': auth.apiKey,
    };
  }

  private requireTradingAuth(): LimitlessTradingAuth {
    const creds = this.#credentials;
    const rawScopedKey = creds?.scopedApiKey;
    const rawScopedSecret = creds?.scopedApiSecret;
    if (rawScopedKey !== undefined || rawScopedSecret !== undefined) {
      const hasKey = typeof rawScopedKey === 'string' && rawScopedKey.trim().length > 0;
      const hasSecret = typeof rawScopedSecret === 'string' && rawScopedSecret.trim().length > 0;
      if (!hasKey || !hasSecret) {
        throw new PredictefyError({
          status: 0,
          code: 'VENUE_CREDENTIALS_REQUIRED',
          message:
            'Limitless scopedApiKey and scopedApiSecret must both be provided for scoped-token authentication',
          retryable: false,
          exchange: 'Limitless',
        });
      }
      if (!API_KEY_RE.test(rawScopedKey)) {
        throw validation('Limitless scopedApiKey is invalid');
      }
      this.resolveScopedSecretBuf(rawScopedSecret);
      return {
        kind: 'scoped',
        scopedApiKey: rawScopedKey,
        scopedApiSecret: rawScopedSecret,
      };
    }
    const rawApiKey = creds?.apiKey;
    if (typeof rawApiKey === 'string' && rawApiKey.trim().length > 0) {
      if (!API_KEY_RE.test(rawApiKey)) {
        throw validation('Limitless apiKey is invalid');
      }
      return {
        kind: 'legacy',
        apiKey: rawApiKey,
      };
    }
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message:
        'Limitless scopedApiKey/scopedApiSecret or legacy apiKey is required for client-side trading',
      retryable: false,
      exchange: 'Limitless',
    });
  }

  private requireCredentials(): LimitlessSigningCredentials;
  private requireCredentials(options: { requirePrivateKey: false }): LimitlessResolvedCredentials;
  private requireCredentials(options?: {
    requirePrivateKey?: boolean;
  }): LimitlessResolvedCredentials {
    const auth = this.requireTradingAuth();
    const rawPrivateKey = this.#credentials?.privateKey;
    if (options?.requirePrivateKey === false) {
      return {
        privateKey: rawPrivateKey,
        walletAddress: this.#credentials?.walletAddress,
        auth,
      };
    }
    if (typeof rawPrivateKey !== 'string' || rawPrivateKey.trim().length === 0) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'Limitless privateKey is required for client-side order creation',
        retryable: false,
        exchange: 'Limitless',
      });
    }
    return {
      privateKey: rawPrivateKey,
      walletAddress: this.#credentials?.walletAddress,
      auth,
    };
  }

  private requireReadCredentials(): { scopedApiKey: string; scopedApiSecret: string } {
    const scopedApiKey = this.#credentials?.scopedApiKey;
    const scopedApiSecret = this.#credentials?.scopedApiSecret;
    if (
      typeof scopedApiKey === 'string' &&
      scopedApiKey.trim().length > 0 &&
      typeof scopedApiSecret === 'string' &&
      scopedApiSecret.trim().length > 0
    ) {
      if (!API_KEY_RE.test(scopedApiKey)) {
        throw validation('Limitless scopedApiKey is invalid');
      }
      return { scopedApiKey, scopedApiSecret };
    }
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message:
        'Limitless scopedApiKey and scopedApiSecret are required for client-side owner reads',
      retryable: false,
      exchange: 'Limitless',
    });
  }

  private requireWallet(
    credentials: Pick<LimitlessSigningCredentials, 'privateKey' | 'walletAddress'>,
  ): Wallet {
    const currentPrivateKey = credentials.privateKey;
    let wallet = this.#cachedPrivateKey === currentPrivateKey ? this.#wallet : undefined;
    const cacheHit = wallet !== undefined;
    if (wallet === undefined) {
      try {
        wallet = new Wallet(normalizePrivateKey(currentPrivateKey));
      } catch {
        this.#wallet = undefined;
        this.#cachedPrivateKey = undefined;
        throw validation('Limitless privateKey is invalid');
      }
    }
    if (
      credentials.walletAddress &&
      credentials.walletAddress.toLowerCase() !== wallet.address.toLowerCase()
    ) {
      if (!cacheHit) {
        this.#wallet = undefined;
        this.#cachedPrivateKey = undefined;
      }
      throw unsupported(
        'smart-wallet signing',
        'this path signs EOA orders only (maker == signer); a differing walletAddress implies a smart wallet',
      );
    }
    if (!cacheHit) {
      this.#wallet = wallet;
      this.#cachedPrivateKey = currentPrivateKey;
    }
    return wallet;
  }

  private checkedSlug(marketId: string): string {
    const slug = marketId?.trim();
    if (!slug) throw validation('Limitless marketId (market slug) is required');
    if (!SLUG_RE.test(slug)) throw validation('Limitless marketId must be a plain market slug');
    return slug;
  }

  private ownerOrdersRequireSlug(): never {
    throw new NotSupportedError({
      status: 501,
      code: 'NOT_SUPPORTED',
      message: 'Limitless exposes owner orders per-market only; pass a market slug',
      retryable: false,
      exchange: 'Limitless',
    });
  }

  private async fetchMarketOrders(
    marketId: string | undefined,
    statusQuery: string,
  ): Promise<AccountOpenOrderRow[]> {
    const trimmed = marketId?.trim();
    if (!trimmed) return this.ownerOrdersRequireSlug();
    if (!SLUG_RE.test(trimmed)) throw validation('Limitless marketId must be a plain market slug');
    const signedPath = `/markets/${encodeURIComponent(trimmed)}/user-orders${statusQuery}`;
    const raw = await this.read<LimitlessOwnerOrdersResponse>(signedPath);
    if (!Array.isArray(raw?.orders)) {
      throw invalidResponse('Limitless user-orders response omitted the required orders array');
    }
    return normalizeLimitlessOpenOrders(raw as Record<string, unknown>, 'owner', trimmed);
  }

  private read<T>(path: string): Promise<T> {
    const credentials = this.requireReadCredentials();
    const secretBuf = this.resolveScopedSecretBuf(credentials.scopedApiSecret);
    return fetchVenueJson<T>(this.fetchImpl, `${this.#baseUrl}${path}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...buildLimitlessRequestHeadersWithSecretBuf(
          credentials.scopedApiKey,
          secretBuf,
          'GET',
          path,
          '',
          this.clock,
        ),
      },
      // Never follow a credential-bearing read to another origin.
      redirect: 'error',
    });
  }

  /** Fetch the market and prove it is an armed v3 simple CLOB market before we sign anything. */
  private async loadSimpleMarket(
    slug: string,
    auth: LimitlessTradingAuth,
  ): Promise<{ slug?: string; tokens: { yes: string; no: string }; ownerFeeRequired: boolean }> {
    const marketPath = `/markets/${encodeURIComponent(slug)}`;
    const market = await fetchVenueJson<LimitlessMarketResponse>(
      this.fetchImpl,
      `${this.#baseUrl}${marketPath}`,
      { method: 'GET', headers: this.tradingHeaders(auth, 'GET', marketPath), redirect: 'error' },
    );
    if (typeof market?.slug === 'string' && market.slug.length > 0 && market.slug !== slug) {
      throw invalidResponse('Limitless market response slug does not match requested marketId');
    }
    if (String(market?.tradeType ?? '').toLowerCase() !== 'clob') {
      throw unsupported('this market', 'only CLOB order-book markets are signable (not AMM/group)');
    }
    if (String(market?.marketType ?? '').toLowerCase() !== 'single') {
      throw unsupported(
        'this market',
        'only single (simple) markets are armed, not group/neg-risk',
      );
    }
    const exchange = market?.venue?.exchange;
    if (!exchange || exchange.toLowerCase() !== LIMITLESS_V3_SIMPLE_EXCHANGE_LOWER) {
      throw unsupported(
        'this market',
        `only the verified v3 simple CTF Exchange domain (${LIMITLESS_V3_SIMPLE_EXCHANGE}) is armed; ` +
          `this market uses ${exchange ?? 'no'} exchange`,
      );
    }
    if (market?.venue?.adapter != null) {
      throw unsupported('this market', 'neg-risk markets (venue.adapter set) are not served here');
    }
    if (market?.expired === true) throw validation('Limitless market is expired');
    if (market?.status && String(market.status).toUpperCase() !== 'FUNDED') {
      throw validation('Limitless market is not open for trading');
    }
    const yes = market?.tokens?.yes;
    const no = market?.tokens?.no;
    if (
      typeof yes !== 'string' ||
      typeof no !== 'string' ||
      !TOKEN_ID_RE.test(yes) ||
      !TOKEN_ID_RE.test(no) ||
      yes === no
    ) {
      throw invalidResponse('Limitless market did not return CLOB token ids');
    }
    return {
      slug: market.slug,
      tokens: { yes, no },
      ownerFeeRequired: marketRequiresOwnerFee(market),
    };
  }

  /** Resolve the caller's own Limitless profile id and effective fee rate (undefined when absent).
   *  rank.feeRateBps is not used: the venue says a profile cap can lower the rank rate. */
  private async resolveProfile(
    address: string,
    auth: LimitlessTradingAuth,
  ): Promise<{ id: number; feeRateBps?: number }> {
    const key = address.toLowerCase();
    const cached = this.profileByAddress.get(key);
    if (cached) return cached;
    const profilePath = `/profiles/public/${address}`;
    const profile = await fetchVenueJson<LimitlessProfileResponse>(
      this.fetchImpl,
      `${this.#baseUrl}${profilePath}`,
      { method: 'GET', headers: this.tradingHeaders(auth, 'GET', profilePath), redirect: 'error' },
    );
    const id = profile?.id;
    if (typeof id !== 'number' || !Number.isFinite(id)) {
      throw invalidResponse(`Limitless could not resolve a profile id for ${address}`);
    }
    const feeRateBps =
      parseFeeRateBps(profile?.effectiveFeeRateBps) ?? parseFeeRateBps(profile?.feeRateBps);
    const resolved = { id, feeRateBps };
    this.profileByAddress.set(key, resolved);
    return resolved;
  }

  /** Require an order id and reject unless every echoed identifying field matches the signed order. */
  private confirmPlaced(
    raw: LimitlessPlaceResponse,
    order: LimitlessRawOrder,
    signature: string,
  ): { id: string; status: LimitlessOrder['status'] } {
    const ord = raw?.order ?? raw;
    const rawId = ord?.id ?? raw?.id;
    const id = rawId === undefined || rawId === null ? '' : String(rawId);
    if (!id) throw invalidResponse('Limitless order response did not contain an order id');
    if (ord?.signature && ord.signature.toLowerCase() !== signature.toLowerCase()) {
      throw invalidResponse('Limitless order response signature does not match the signed order');
    }
    if (ord?.maker && ord.maker.toLowerCase() !== order.maker.toLowerCase()) {
      throw invalidResponse('Limitless order response maker does not match the signed order');
    }
    if (ord?.tokenId !== undefined && String(ord.tokenId) !== order.tokenId) {
      throw invalidResponse('Limitless order response tokenId does not match the signed order');
    }
    if (ord?.side !== undefined && normalizeSide(ord.side) !== order.side) {
      throw invalidResponse('Limitless order response side does not match the signed order');
    }
    return { id, status: normalizeStatus(ord?.status ?? raw?.status) };
  }
}

// ---------------------------------------------------------------------------
// Wave 3 Direct Zero-Hop Adapter (DirectSession / VenueDirectAdapter)
// ---------------------------------------------------------------------------

const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const SIGNATURE_HEX_RE = /^0x[0-9a-fA-F]{130}$/;
const RAW_ATOM_RE = /^(0|[1-9]\d*)$/;
const DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const PRIVATE_KEY_HEX_RE = /^(?:0x)?[\da-fA-F]{64}$/;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_RECEIPT_DECIMAL_LEN = 64;
const MAX_MAKER_MATCHES = 1024;
const MAX_TRACKED_SIGNED_ORDERS = 1024;
const FILLED_QTY_KEYS = [
  'filledQuantity',
  'filledSize',
  'filled',
  'matchedQuantity',
  'matchedSize',
  'executedQuantity',
  'executedSize',
] as const;
const AVG_PRICE_KEYS = ['avgExecutionPrice', 'averagePrice'] as const;
const ID_KEYS = ['id', 'orderId'] as const;
const STATUS_KEYS = ['status', 'state'] as const;
const REMAINING_KEYS = ['remainingQuantity', 'remainingSize'] as const;

interface SignedOrderBinding {
  salt: bigint;
  signatureLower: string;
}

export interface LimitlessCtfOrderDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: string;
}

export interface LimitlessCtfOrderInput {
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

export interface LimitlessCtfOrderSignOutput {
  digest: string;
  signature: string;
  signer: string;
}

export interface LimitlessNativeCtfOrderSigner {
  readonly closed?: boolean;
  readonly address: string;
  signOrder(
    domain: LimitlessCtfOrderDomain,
    order: LimitlessCtfOrderInput,
  ): LimitlessCtfOrderSignOutput;
  close(): void;
}

type LimitlessNativeAddonSurface = NativeAddon & {
  CtfOrderSigner?: new (secretKey: Uint8Array) => LimitlessNativeCtfOrderSigner;
};

export interface LimitlessDirectAdapterOptions {
  /** Base origin for Limitless REST API (defaults to https://api.limitless.exchange). */
  origin?: string;
  /** 32-byte secp256k1 private key hex (optional 0x prefix). Required unless `signer` is supplied. */
  privateKey?: string;
  /** Expected EOA wallet address (validated against the signing key / native signer). */
  walletAddress?: string;
  /** Limitless numeric owner profile id included in POST /orders payloads. */
  ownerId: number;
  /** Optional Limitless API key sent via `x-api-key`. */
  apiKey?: string;
  /** Optional scoped API key sent via `lmts-api-key` (paired with `scopedApiSecret`). */
  scopedApiKey?: string;
  /** Optional base64-encoded scoped API secret for HMAC auth via `buildLimitlessRequestHeaders`. */
  scopedApiSecret?: string;
  /**
   * Native `CtfOrderSigner` override:
   * - `undefined`: auto-discover `@predictefy/exec-core-node` `CtfOrderSigner` with `ethers` fallback.
   * - `false`: force the `ethers` fallback signer.
   * - object: use the caller-supplied signer (caller retains ownership on `close()`).
   */
  signer?: LimitlessNativeCtfOrderSigner | false;
  /** Default order expiration in unix seconds (0 = no expiration). */
  expiration?: number;
  /** Clock function returning unix epoch milliseconds (defaults to `Date.now`). */
  nowMs?: () => number;
}

type DirectOrderStatusBucket = 'open' | 'partial' | 'filled' | 'canceled' | 'expired' | 'rejected';
type DirectSettlementStatus =
  | 'UNMATCHED'
  | 'MATCHED'
  | 'PENDING'
  | 'MINED'
  | 'CONFIRMED'
  | 'RETRYING'
  | 'FAILED'
  | 'DELAYED'
  | 'CANCELED';

function directLimitlessOrigin(raw = DEFAULT_LIMITLESS_BASE_URL): string {
  directCheck(typeof raw === 'string');
  const url = new URL(raw);
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  directCheck(url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
  directCheck(raw === url.origin || raw === url.origin + '/');
  return url.origin;
}

function directLimitlessId(value: unknown): value is string {
  return validId(value) && value !== '.' && value !== '..' && !SURROGATE_RE.test(value);
}

function parseDirectOrderId(value: unknown): string {
  if (typeof value === 'number') {
    directCheck(Number.isSafeInteger(value) && value > 0);
    return String(value);
  }
  if (typeof value === 'string') {
    directCheck(directLimitlessId(value));
    return value;
  }
  throw Error('Invalid venue response');
}

function parseDirectTokenId(value: unknown): string {
  directCheck(typeof value === 'string' && TOKEN_ID_RE.test(value));
  const parsed = BigInt(value);
  directCheck(parsed <= MAX_UINT256);
  return value;
}

function parseRawAtoms(value: unknown): bigint {
  if (typeof value === 'number') {
    directCheck(Number.isSafeInteger(value) && value >= 0);
    return BigInt(value);
  }
  if (typeof value === 'string') {
    directCheck(RAW_ATOM_RE.test(value) && value.length <= MAX_RECEIPT_DECIMAL_LEN);
    return BigInt(value);
  }
  throw Error('Invalid venue response');
}

function parseDecimalValue(value: unknown): { units: bigint; scale: number } {
  let text: string;
  if (typeof value === 'number') {
    directCheck(Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
    const scaled = toScaledDecimal(value);
    directCheck(scaled.scale >= 0 && scaled.scale <= MAX_RECEIPT_DECIMAL_LEN);
    return scaled;
  }
  if (typeof value === 'string') {
    directCheck(value.length <= MAX_RECEIPT_DECIMAL_LEN && DECIMAL_RE.test(value));
    text = value;
  } else {
    throw Error('Invalid venue response');
  }
  const dot = text.indexOf('.');
  const scale = dot < 0 ? 0 : text.length - dot - 1;
  const units = BigInt(dot < 0 ? text : text.slice(0, dot) + text.slice(dot + 1));
  return { units, scale };
}

function parseStrictSide(value: unknown): 0 | 1 {
  if (value === 0 || value === '0') return 0;
  if (value === 1 || value === '1') return 1;
  if (typeof value === 'string') {
    const upper = value.toUpperCase();
    if (upper === 'BUY') return 0;
    if (upper === 'SELL') return 1;
  }
  throw Error('Invalid venue response');
}

function parseOrderStatusBucket(value: unknown): { bucket: DirectOrderStatusBucket; raw: string } {
  directCheck(typeof value === 'string');
  const raw = value.toUpperCase();
  switch (raw) {
    case 'LIVE':
    case 'OPEN':
    case 'ACTIVE':
    case 'PENDING':
    case 'ACCEPTED':
    case 'NEW':
    case 'DELAYED':
    case 'RETRYING':
    case 'UNMATCHED':
      return { bucket: 'open', raw };
    case 'PARTIALLY_FILLED':
    case 'PARTIALLY-FILLED':
    case 'PARTIAL':
      return { bucket: 'partial', raw };
    case 'MATCHED':
    case 'FILLED':
      return { bucket: 'filled', raw };
    case 'CANCELLED':
    case 'CANCELED':
      return { bucket: 'canceled', raw };
    case 'EXPIRED':
      return { bucket: 'expired', raw };
    case 'REJECTED':
    case 'FAILED':
    case 'INVALID':
      return { bucket: 'rejected', raw };
    default:
      throw Error('Invalid venue response');
  }
}

function parseSettlementStatus(value: unknown): DirectSettlementStatus {
  directCheck(typeof value === 'string');
  const upper = value.toUpperCase();
  if (upper === 'CANCELLED' || upper === 'CANCELED') return 'CANCELED';
  switch (upper) {
    case 'UNMATCHED':
    case 'MATCHED':
    case 'PENDING':
    case 'MINED':
    case 'CONFIRMED':
    case 'RETRYING':
    case 'FAILED':
    case 'DELAYED':
      return upper;
    default:
      throw Error('Invalid venue response');
  }
}

function verifyStrictEip2Signature(digest: string, signature: string, expectedOwner: string): void {
  directCheck(SIGNATURE_HEX_RE.test(signature));
  const vByte = Number.parseInt(signature.slice(130, 132), 16);
  directCheck(vByte === 27 || vByte === 28);
  const parsed = Signature.from(signature);
  const sVal = BigInt(parsed.s);
  directCheck(sVal >= 1n && sVal <= SECP256K1_HALF_N);
  directCheck(getAddress(recoverAddress(digest, signature)) === expectedOwner);
}

function hasPresentError(obj: Record<string, unknown> | undefined): boolean {
  if (!obj || !Object.hasOwn(obj, 'error')) return false;
  const err = obj.error;
  if (err === undefined || err === null || err === '') return false;
  if (typeof err === 'string') return true;
  if (directRecord(err)) return Object.keys(err).length > 0;
  // Non-string/non-object truthy or false error payloads are malformed.
  throw Error('Invalid venue response');
}

function unwrapSingleOptionalObject(
  candidates: readonly unknown[],
): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    directCheck(directRecord(candidate));
    directCheck(found === undefined);
    found = candidate;
  }
  return found;
}

function unwrapOrderEnvelope(body: Record<string, unknown>): {
  dataObj?: Record<string, unknown>;
  orderObj?: Record<string, unknown>;
  ord: Record<string, unknown>;
  levels: Record<string, unknown>[];
  execution?: Record<string, unknown>;
  makerMatches?: unknown[];
} {
  const dataObj =
    body.data === undefined || body.data === null
      ? undefined
      : (directCheck(directRecord(body.data)), body.data);
  const orderObj = unwrapSingleOptionalObject([body.order, dataObj?.order]);
  const ord = orderObj ?? dataObj ?? body;
  const levels: Record<string, unknown>[] = [body];
  if (dataObj) levels.push(dataObj);
  if (orderObj) levels.push(orderObj);
  const execution = unwrapSingleOptionalObject([
    body.execution,
    body.orderExecution,
    orderObj?.execution,
    dataObj?.execution,
  ]);
  const matchCandidates = [body.makerMatches, dataObj?.makerMatches, orderObj?.makerMatches];
  let makerMatches: unknown[] | undefined;
  for (const candidate of matchCandidates) {
    if (candidate === undefined || candidate === null) continue;
    directCheck(Array.isArray(candidate) && candidate.length <= MAX_MAKER_MATCHES);
    directCheck(makerMatches === undefined);
    makerMatches = candidate;
  }
  return { dataObj, orderObj, ord, levels, execution, makerMatches };
}

function validateConsistentOrderId(levels: readonly Record<string, unknown>[]): string | undefined {
  let resolved: string | undefined;
  for (let i = 0; i < levels.length; i += 1) {
    const level = levels[i]!;
    for (let k = 0; k < ID_KEYS.length; k += 1) {
      const key = ID_KEYS[k]!;
      if (!Object.hasOwn(level, key)) continue;
      const raw = level[key];
      if (raw === undefined || raw === null || raw === '') continue;
      const parsed = parseDirectOrderId(raw);
      directCheck(resolved === undefined || resolved === parsed);
      resolved = parsed;
    }
  }
  return resolved;
}

function hasBlankOrNullOrderId(levels: readonly Record<string, unknown>[]): boolean {
  for (let i = 0; i < levels.length; i += 1) {
    const level = levels[i]!;
    for (let k = 0; k < ID_KEYS.length; k += 1) {
      const key = ID_KEYS[k]!;
      if (!Object.hasOwn(level, key)) continue;
      const raw = level[key];
      if (raw !== undefined && raw !== null && raw !== '') return false;
    }
  }
  return true;
}

interface ParsedOrderExpectation {
  marketId: string;
  tokenId: string;
  side: 0 | 1;
  priceAtomsVal: bigint;
  shareAtomsVal: bigint;
  expectedUsdcAtoms: bigint;
  limitPriceScaled: { units: bigint; scale: number };
  limitSizeScaled: { units: bigint; scale: number };
}

function buildOrderExpectation(order: Readonly<DirectOrder>): ParsedOrderExpectation {
  directCheck(
    directRecord(order) &&
      directLimitlessId(order.marketId) &&
      SLUG_RE.test(order.marketId) &&
      (order.side === 'buy' || order.side === 'sell') &&
      typeof order.price === 'number' &&
      Number.isFinite(order.price) &&
      typeof order.size === 'number' &&
      Number.isFinite(order.size),
  );
  const tokenId = parseDirectTokenId(order.outcomeId);
  const side: 0 | 1 = order.side === 'buy' ? 0 : 1;
  const shares = shareAtoms(order.size);
  const price = priceAtoms(order.price);
  const usdc = (price * shares + (side === 0 ? 0n : ATOM_BIG - 1n)) / ATOM_BIG;
  directCheck(usdc > 0n);
  return {
    marketId: order.marketId,
    tokenId,
    side,
    priceAtomsVal: price,
    shareAtomsVal: shares,
    expectedUsdcAtoms: usdc,
    limitPriceScaled: toScaledDecimal(order.price),
    limitSizeScaled: toScaledDecimal(order.size),
  };
}

function validateEchoedIdentity(
  levels: readonly Record<string, unknown>[],
  expectedOwner: string,
  expectedOwnerId: number,
  expectation: ParsedOrderExpectation | undefined,
  signedOrderCheck?: { required: boolean; binding?: SignedOrderBinding },
): void {
  let seenMaker: string | undefined;
  let seenSigner: string | undefined;
  let seenMarket: string | undefined;
  let seenToken: string | undefined;
  let seenSide: 0 | 1 | undefined;
  let seenOwnerId: number | undefined;
  let seenPrice: { units: bigint; scale: number } | undefined;
  let seenMakerAmt: bigint | undefined;
  let seenTakerAmt: bigint | undefined;
  let seenSignature: string | undefined;
  let seenSalt: bigint | undefined;

  for (const level of levels) {
    if (level.maker !== undefined && level.maker !== null) {
      directCheck(typeof level.maker === 'string' && isAddress(level.maker));
      const addr = getAddress(level.maker);
      directCheck(seenMaker === undefined || seenMaker === addr);
      seenMaker = addr;
    }
    if (level.signer !== undefined && level.signer !== null) {
      directCheck(typeof level.signer === 'string' && isAddress(level.signer));
      const addr = getAddress(level.signer);
      directCheck(seenSigner === undefined || seenSigner === addr);
      seenSigner = addr;
    }
    if (level.ownerId !== undefined && level.ownerId !== null) {
      directCheck(
        typeof level.ownerId === 'number' &&
          Number.isSafeInteger(level.ownerId) &&
          level.ownerId > 0,
      );
      directCheck(seenOwnerId === undefined || seenOwnerId === level.ownerId);
      seenOwnerId = level.ownerId;
    }
    // The venue sends its own numeric id as marketId, which cannot be compared with the slug. The
    // signature does not cover the slug either, so the nested market.slug must be checked.
    const marketId = TOKEN_ID_RE.test(String(level.marketId)) ? undefined : level.marketId;
    const nestedSlug = directRecord(level.market) ? level.market.slug : undefined;
    if (level.marketSlug !== undefined && level.marketSlug !== null) {
      directCheck(typeof level.marketSlug === 'string' && SLUG_RE.test(level.marketSlug));
      directCheck(seenMarket === undefined || seenMarket === level.marketSlug);
      seenMarket = level.marketSlug;
    }
    if (marketId !== undefined && marketId !== null) {
      directCheck(typeof marketId === 'string' && SLUG_RE.test(marketId));
      directCheck(seenMarket === undefined || seenMarket === marketId);
      seenMarket = marketId;
    }
    if (nestedSlug !== undefined && nestedSlug !== null) {
      directCheck(typeof nestedSlug === 'string' && SLUG_RE.test(nestedSlug));
      directCheck(seenMarket === undefined || seenMarket === nestedSlug);
      seenMarket = nestedSlug;
    }
    if (level.tokenId !== undefined && level.tokenId !== null) {
      const tokenId = parseDirectTokenId(
        typeof level.tokenId === 'number' &&
          Number.isSafeInteger(level.tokenId) &&
          level.tokenId >= 0
          ? String(level.tokenId)
          : level.tokenId,
      );
      directCheck(seenToken === undefined || seenToken === tokenId);
      seenToken = tokenId;
    }
    if (level.side !== undefined && level.side !== null) {
      const side = parseStrictSide(level.side);
      directCheck(seenSide === undefined || seenSide === side);
      seenSide = side;
    }
    if (Object.hasOwn(level, 'price') && level.price !== undefined) {
      const price = parseDecimalValue(level.price);
      directCheck(
        compareScaled(price, { units: 0n, scale: 0 }) > 0 &&
          compareScaled(price, { units: 1n, scale: 0 }) < 0,
      );
      directCheck(seenPrice === undefined || compareScaled(seenPrice, price) === 0);
      seenPrice = price;
    }
    if (level.makerAmount !== undefined && level.makerAmount !== null) {
      const amt = parseRawAtoms(level.makerAmount);
      directCheck(amt > 0n);
      directCheck(seenMakerAmt === undefined || seenMakerAmt === amt);
      seenMakerAmt = amt;
    }
    if (level.takerAmount !== undefined && level.takerAmount !== null) {
      const amt = parseRawAtoms(level.takerAmount);
      directCheck(amt > 0n);
      directCheck(seenTakerAmt === undefined || seenTakerAmt === amt);
      seenTakerAmt = amt;
    }
    if (level.signature !== undefined && level.signature !== null) {
      directCheck(typeof level.signature === 'string' && SIGNATURE_HEX_RE.test(level.signature));
      const sigLower = level.signature.toLowerCase();
      directCheck(seenSignature === undefined || seenSignature === sigLower);
      seenSignature = sigLower;
    }
    if (level.salt !== undefined && level.salt !== null) {
      const saltAtoms = parseRawAtoms(level.salt);
      directCheck(saltAtoms > 0n);
      directCheck(seenSalt === undefined || seenSalt === saltAtoms);
      seenSalt = saltAtoms;
    }
  }

  if (signedOrderCheck?.required && (seenSignature !== undefined || seenSalt !== undefined)) {
    const binding = signedOrderCheck.binding;
    directCheck(binding !== undefined);
    if (seenSignature !== undefined) directCheck(seenSignature === binding.signatureLower);
    if (seenSalt !== undefined) directCheck(seenSalt === binding.salt);
  }

  if (seenMaker && seenSigner) directCheck(seenMaker === seenSigner);
  if (expectedOwner) {
    if (seenMaker) directCheck(seenMaker === expectedOwner);
    if (seenSigner) directCheck(seenSigner === expectedOwner);
  }
  if (expectedOwnerId > 0 && seenOwnerId !== undefined) {
    directCheck(seenOwnerId === expectedOwnerId);
  }
  if (expectation) {
    if (seenMarket !== undefined) directCheck(seenMarket === expectation.marketId);
    if (seenToken !== undefined) directCheck(seenToken === expectation.tokenId);
    if (seenSide !== undefined) directCheck(seenSide === expectation.side);
    if (seenPrice !== undefined) {
      directCheck(compareScaled(seenPrice, expectation.limitPriceScaled) === 0);
    }
    if (seenMakerAmt !== undefined) {
      const expectedMaker =
        expectation.side === 0 ? expectation.expectedUsdcAtoms : expectation.shareAtomsVal;
      directCheck(seenMakerAmt === expectedMaker);
    }
    if (seenTakerAmt !== undefined) {
      const expectedTaker =
        expectation.side === 0 ? expectation.shareAtomsVal : expectation.expectedUsdcAtoms;
      directCheck(seenTakerAmt === expectedTaker);
    }
  }
}

interface ReconciledFill {
  sizeAtoms: bigint;
  size: number;
  price: number;
  priceNum: bigint;
  priceDen: bigint;
  fillId: string;
}

interface ParsedTotalsRaw {
  contractsGross: bigint;
  contractsNet: bigint | null;
  contractsFee: bigint | null;
  usdGross: bigint | null;
  usdNet: bigint | null;
  usdFee: bigint | null;
}

interface ParsedMakerMatch {
  atoms: bigint;
  price?: { units: bigint; scale: number };
}

interface ParsedMakerMatches {
  legs: readonly ParsedMakerMatch[];
  totalAtoms: bigint;
  matchCount: number;
  allPriced: boolean;
  weightedNum: bigint;
  weightedScale: number;
  firstMatchId?: string;
  prices: Array<{ units: bigint; scale: number }>;
}

function parseTotalsRaw(execution: Record<string, unknown>): ParsedTotalsRaw | null {
  if (execution.totalsRaw === undefined || execution.totalsRaw === null) return null;
  directCheck(directRecord(execution.totalsRaw));
  const raw = execution.totalsRaw;
  const contractsGross = parseRawAtoms(raw.contractsGross);
  const contractsNet = raw.contractsNet == null ? null : parseRawAtoms(raw.contractsNet);
  const contractsFee = raw.contractsFee == null ? null : parseRawAtoms(raw.contractsFee);
  const usdGross = raw.usdGross == null ? null : parseRawAtoms(raw.usdGross);
  const usdNet = raw.usdNet == null ? null : parseRawAtoms(raw.usdNet);
  const usdFee = raw.usdFee == null ? null : parseRawAtoms(raw.usdFee);
  if (contractsNet !== null && contractsFee !== null) {
    directCheck(contractsNet + contractsFee === contractsGross);
  }
  if (usdGross !== null && usdNet !== null && usdFee !== null) {
    directCheck(usdNet + usdFee === usdGross);
  }
  return { contractsGross, contractsNet, contractsFee, usdGross, usdNet, usdFee };
}

function assertZeroTotals(totals: ParsedTotalsRaw): void {
  directCheck(totals.contractsGross === 0n);
  directCheck(totals.contractsNet === null || totals.contractsNet === 0n);
  directCheck(totals.contractsFee === null || totals.contractsFee === 0n);
  directCheck(totals.usdGross === null || totals.usdGross === 0n);
  directCheck(totals.usdNet === null || totals.usdNet === 0n);
  directCheck(totals.usdFee === null || totals.usdFee === 0n);
}

function assertNoExecutionTxRefs(execution: Record<string, unknown> | undefined): void {
  if (!execution) return;
  directCheck(
    execution.txHash === undefined || execution.txHash === null || execution.txHash === '',
  );
  directCheck(
    execution.tradeEventId === undefined ||
      execution.tradeEventId === null ||
      execution.tradeEventId === '',
  );
}

function collectScaledField(
  levels: readonly Record<string, unknown>[],
  execution: Record<string, unknown> | undefined,
  keys: readonly string[],
): { units: bigint; scale: number } | null {
  let seen: { units: bigint; scale: number } | null = null;
  const checkSource = (source: Record<string, unknown>) => {
    for (let k = 0; k < keys.length; k += 1) {
      const key = keys[k]!;
      if (!Object.hasOwn(source, key)) continue;
      const raw = source[key];
      if (raw === undefined || raw === null) continue;
      const parsed = parseDecimalValue(raw);
      if (seen !== null) {
        directCheck(compareScaled(seen, parsed) === 0);
      } else {
        seen = parsed;
      }
    }
  };
  for (let i = 0; i < levels.length; i += 1) checkSource(levels[i]!);
  if (execution) checkSource(execution);
  return seen;
}

function collectReportedFillQty(
  levels: readonly Record<string, unknown>[],
  execution?: Record<string, unknown>,
): { units: bigint; scale: number } | null {
  return collectScaledField(levels, execution, FILLED_QTY_KEYS);
}

function assertNoPositiveReportedFill(
  levels: readonly Record<string, unknown>[],
  execution?: Record<string, unknown>,
): void {
  const reported = collectReportedFillQty(levels, execution);
  if (reported !== null) directCheck(reported.units === 0n);
}

function collectAvgExecutionPrice(
  levels: readonly Record<string, unknown>[],
  execution?: Record<string, unknown>,
): { units: bigint; scale: number } | null {
  return collectScaledField(levels, execution, AVG_PRICE_KEYS);
}

function parseExecutionFlags(execution: Record<string, unknown> | undefined): {
  settlementStatus?: DirectSettlementStatus;
  matched?: boolean;
} {
  let settlementStatus: DirectSettlementStatus | undefined;
  let matched: boolean | undefined;
  if (execution) {
    if (execution.settlementStatus !== undefined && execution.settlementStatus !== null) {
      settlementStatus = parseSettlementStatus(execution.settlementStatus);
    }
    if (execution.matched !== undefined && execution.matched !== null) {
      directCheck(typeof execution.matched === 'boolean');
      matched = execution.matched;
    }
  }
  // Check explicit matched/settlementStatus consistency.
  if (matched === true) {
    directCheck(settlementStatus !== 'UNMATCHED' && settlementStatus !== 'FAILED');
  }
  if (matched === false) {
    directCheck(
      settlementStatus !== 'MATCHED' &&
        settlementStatus !== 'MINED' &&
        settlementStatus !== 'CONFIRMED',
    );
  }
  return { settlementStatus, matched };
}

function parseMakerMatches(
  makerMatches: readonly unknown[] | undefined,
): ParsedMakerMatches | null {
  if (!makerMatches || makerMatches.length === 0) return null;
  let totalAtoms = 0n;
  let allPriced = true;
  let maxScale = 0;
  let firstMatchId: string | undefined;
  const seenIds = new Set<string>();
  const parsed: ParsedMakerMatch[] = [];

  for (let i = 0; i < makerMatches.length; i += 1) {
    // Reject sparse holes and non-object entries.
    directCheck(Object.hasOwn(makerMatches, i));
    const entry = makerMatches[i];
    directCheck(directRecord(entry));
    const atoms = parseRawAtoms(entry.matchedSize);
    directCheck(atoms > 0n);
    totalAtoms += atoms;
    if (entry.id !== undefined && entry.id !== null) {
      const matchId = parseDirectOrderId(entry.id);
      directCheck(!seenIds.has(matchId));
      seenIds.add(matchId);
      if (i === 0) firstMatchId = matchId;
    }
    // Limitless documents fillPrice as the execution price of a match.
    const rawPrice = entry.fillPrice ?? entry.price;
    if (rawPrice !== undefined && rawPrice !== null) {
      const p = parseDecimalValue(rawPrice);
      directCheck(
        compareScaled(p, { units: 0n, scale: 0 }) > 0 &&
          compareScaled(p, { units: 1n, scale: 0 }) <= 0,
      );
      if (p.scale > maxScale) maxScale = p.scale;
      parsed.push({ atoms, price: p });
    } else {
      allPriced = false;
      parsed.push({ atoms });
    }
  }

  let weightedNum = 0n;
  const prices: Array<{ units: bigint; scale: number }> = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i]!;
    if (item.price !== undefined) {
      prices.push(item.price);
      if (allPriced) {
        weightedNum += item.atoms * item.price.units * pow10BigInt(maxScale - item.price.scale);
      }
    }
  }
  return {
    legs: parsed,
    totalAtoms,
    matchCount: parsed.length,
    allPriced,
    weightedNum,
    weightedScale: maxScale,
    firstMatchId,
    prices,
  };
}

/**
 * Whether the cash is the cost of the matches, with each match rounded down or up to a whole unit.
 * A match with an exact cost has nothing to round, so it allows no difference. A match that states
 * no price can cost anything from `lowest` to `highest`.
 */
function isRoundedCost(
  cash: bigint,
  legs: readonly ParsedMakerMatch[],
  lowest?: { units: bigint; scale: number },
  highest = lowest,
): boolean {
  let low = 0n;
  let high = 0n;
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i]!;
    const min = leg.price ?? lowest;
    const max = leg.price ?? highest;
    if (min === undefined || max === undefined) return false;
    const maxDen = pow10BigInt(max.scale);
    low += (leg.atoms * min.units) / pow10BigInt(min.scale);
    high += (leg.atoms * max.units + maxDen - 1n) / maxDen;
  }
  return cash >= low && cash <= high;
}

function checkIndividualMatchPrices(
  matches: ParsedMakerMatches | null,
  expectation: ParsedOrderExpectation | undefined,
): void {
  if (!matches || !expectation) return;
  for (let i = 0; i < matches.prices.length; i += 1) {
    const p = matches.prices[i]!;
    checkExecutionPriceWithinLimit(
      p.units,
      pow10BigInt(p.scale),
      expectation.side,
      expectation.limitPriceScaled,
    );
  }
}

function isExecutionPriceWithinLimit(
  priceNum: bigint,
  priceDen: bigint,
  side: 0 | 1,
  limitPrice: { units: bigint; scale: number },
): boolean {
  const scaleFactor = pow10BigInt(limitPrice.scale);
  const lhs = priceNum * scaleFactor;
  const rhs = limitPrice.units * priceDen;
  return side === 0 ? lhs <= rhs : lhs >= rhs;
}

function checkExecutionPriceWithinLimit(
  priceNum: bigint,
  priceDen: bigint,
  side: 0 | 1,
  limitPrice: { units: bigint; scale: number },
): void {
  directCheck(isExecutionPriceWithinLimit(priceNum, priceDen, side, limitPrice));
}

function reconcileFillEvidence(
  ord: Record<string, unknown>,
  levels: readonly Record<string, unknown>[],
  execution: Record<string, unknown> | undefined,
  makerMatches: readonly unknown[] | undefined,
  venueOrderId: string,
  expectation: ParsedOrderExpectation | undefined,
  fallbackSide: 0 | 1 | undefined,
  isCanceledOrExpired: boolean,
): ReconciledFill | null {
  const totals = execution ? parseTotalsRaw(execution) : null;
  const matches = parseMakerMatches(makerMatches);

  const txHash =
    execution?.txHash !== undefined && execution.txHash !== null && execution.txHash !== ''
      ? (directCheck(directLimitlessId(execution.txHash)), execution.txHash)
      : undefined;
  const tradeEventId =
    execution?.tradeEventId !== undefined &&
    execution.tradeEventId !== null &&
    execution.tradeEventId !== ''
      ? (directCheck(directLimitlessId(execution.tradeEventId)), execution.tradeEventId)
      : undefined;
  const fillId =
    txHash ??
    tradeEventId ??
    (matches?.matchCount === 1 && matches.firstMatchId ? matches.firstMatchId : venueOrderId);

  if (totals) {
    if (totals.contractsGross === 0n) {
      assertZeroTotals(totals);
      directCheck(matches === null);
      assertNoPositiveReportedFill(levels, execution);
      assertNoExecutionTxRefs(execution);
      return null;
    }
    directCheck(totals.usdGross !== null && totals.usdGross > 0n);
    directCheck(totals.usdGross <= totals.contractsGross);
    if (matches) {
      directCheck(matches.totalAtoms === totals.contractsGross);
      if (matches.allPriced) directCheck(isRoundedCost(totals.usdGross, matches.legs));
    }
    let priceNum = totals.usdGross;
    let priceDen = totals.contractsGross;
    if (expectation) {
      directCheck(totals.contractsGross <= expectation.shareAtomsVal);
      checkIndividualMatchPrices(matches, expectation);
      if (matches) {
        // An average can hide an unpriced match beyond the limit, so the cash left after the priced
        // matches must fit it: up to a buy limit, or from a sell limit up to one.
        const limit = expectation.limitPriceScaled;
        const [lowest, highest] =
          expectation.side === 0
            ? [{ units: 0n, scale: 0 }, limit]
            : [limit, { units: 1n, scale: 0 }];
        directCheck(isRoundedCost(totals.usdGross, matches.legs, lowest, highest));
      }
    }
    if (matches?.allPriced) {
      // The stated prices agree with the cash (checked above) and carry no rounding.
      priceNum = matches.weightedNum;
      priceDen = matches.totalAtoms * pow10BigInt(matches.weightedScale);
    } else if (expectation) {
      const limit = expectation.limitPriceScaled;
      const limitDen = pow10BigInt(limit.scale);
      if (
        !isExecutionPriceWithinLimit(
          totals.usdGross,
          totals.contractsGross,
          expectation.side,
          limit,
        )
      ) {
        // Each match can round the cash by one unit, which must not look like a fill beyond the
        // limit. Only clamp back to the limit when cash rounds past it, never overwriting genuine
        // price improvement when totals are already within the limit.
        const legs = matches?.legs ?? [{ atoms: totals.contractsGross }];
        const atLimit = matches?.prices.every((p) => compareScaled(p, limit) === 0) ?? true;
        directCheck(atLimit && isRoundedCost(totals.usdGross, legs, limit));
        priceNum = limit.units;
        priceDen = limitDen;
      }
    }
    const size = Number(totals.contractsGross) / TOKEN_ATOM;
    const price = Number(priceNum) / Number(priceDen);
    directCheck(
      Number.isFinite(size) && size > 0 && Number.isFinite(price) && price > 0 && price <= 1,
    );
    return {
      sizeAtoms: totals.contractsGross,
      size,
      price,
      priceNum,
      priceDen,
      fillId,
    };
  }

  if (matches) {
    // Limit price alone is never evidence of an execution price.
    directCheck(matches.allPriced && matches.totalAtoms > 0n);
    const priceDen = matches.totalAtoms * pow10BigInt(matches.weightedScale);
    directCheck(matches.weightedNum > 0n && matches.weightedNum <= priceDen);
    if (expectation) {
      directCheck(matches.totalAtoms <= expectation.shareAtomsVal);
      checkIndividualMatchPrices(matches, expectation);
      checkExecutionPriceWithinLimit(
        matches.weightedNum,
        priceDen,
        expectation.side,
        expectation.limitPriceScaled,
      );
    }
    const size = Number(matches.totalAtoms) / TOKEN_ATOM;
    const price = Number(matches.weightedNum) / Number(priceDen);
    directCheck(
      Number.isFinite(size) && size > 0 && Number.isFinite(price) && price > 0 && price <= 1,
    );
    return {
      sizeAtoms: matches.totalAtoms,
      size,
      price,
      priceNum: matches.weightedNum,
      priceDen,
      fillId,
    };
  }

  const filledScaled = collectReportedFillQty(levels, execution);
  if (filledScaled !== null) {
    const remainingRaw = ord.remainingQuantity ?? ord.remainingSize;
    if (remainingRaw !== undefined && remainingRaw !== null) {
      const remScaled = parseDecimalValue(remainingRaw);
      const scale = Math.max(filledScaled.scale, remScaled.scale);
      const sumUnits =
        filledScaled.units * pow10BigInt(scale - filledScaled.scale) +
        remScaled.units * pow10BigInt(scale - remScaled.scale);
      if (expectation) {
        const cmp = compareScaled({ units: sumUnits, scale }, expectation.limitSizeScaled);
        directCheck(isCanceledOrExpired ? cmp <= 0 : cmp === 0);
      }
    }
    if (filledScaled.units === 0n) return null;
    if (expectation) {
      directCheck(compareScaled(filledScaled, expectation.limitSizeScaled) <= 0);
    }
    const avgScaled = collectAvgExecutionPrice(levels, execution);
    directCheck(avgScaled !== null);
    directCheck(
      compareScaled(avgScaled, { units: 0n, scale: 0 }) > 0 &&
        compareScaled(avgScaled, { units: 1n, scale: 0 }) <= 0,
    );
    const side = expectation?.side ?? fallbackSide;
    const avgPriceDen = pow10BigInt(avgScaled.scale);
    if (expectation && side !== undefined) {
      checkExecutionPriceWithinLimit(
        avgScaled.units,
        avgPriceDen,
        side,
        expectation.limitPriceScaled,
      );
    }
    const size = Number(`${filledScaled.units}e-${filledScaled.scale}`);
    const price = Number(`${avgScaled.units}e-${avgScaled.scale}`);
    directCheck(
      Number.isFinite(size) && size > 0 && Number.isFinite(price) && price > 0 && price <= 1,
    );
    const scaledAtomsNum = filledScaled.units * ATOM_BIG;
    const scaledAtomsDen = pow10BigInt(filledScaled.scale);
    directCheck(scaledAtomsNum % scaledAtomsDen === 0n);
    const sizeAtoms = scaledAtomsNum / scaledAtomsDen;
    return {
      sizeAtoms,
      size,
      price,
      priceNum: avgScaled.units,
      priceDen: avgPriceDen,
      fillId,
    };
  }

  return null;
}

function collectStatuses(levels: readonly Record<string, unknown>[]): {
  bucket?: DirectOrderStatusBucket;
  raw?: string;
} {
  let bucket: DirectOrderStatusBucket | undefined;
  let raw: string | undefined;
  for (let i = 0; i < levels.length; i += 1) {
    const level = levels[i]!;
    for (let k = 0; k < STATUS_KEYS.length; k += 1) {
      const key = STATUS_KEYS[k]!;
      if (!Object.hasOwn(level, key) || level[key] === undefined || level[key] === null) continue;
      const parsed = parseOrderStatusBucket(level[key]);
      if (bucket !== undefined) {
        directCheck(bucket === parsed.bucket);
        if (parsed.raw === 'FILLED') raw = 'FILLED';
      } else {
        bucket = parsed.bucket;
        raw = parsed.raw;
      }
    }
  }
  return { bucket, raw };
}

function validateRemainingZero(levels: readonly Record<string, unknown>[]): void {
  for (let i = 0; i < levels.length; i += 1) {
    const level = levels[i]!;
    for (let k = 0; k < REMAINING_KEYS.length; k += 1) {
      const key = REMAINING_KEYS[k]!;
      if (level[key] === undefined || level[key] === null) continue;
      const rem = parseDecimalValue(level[key]);
      directCheck(rem.units === 0n);
    }
  }
}

function parseDirectLimitlessOrderReceipt(
  body: Record<string, unknown>,
  expectedOwner: string,
  expectedOwnerId: number,
  order: Readonly<DirectOrder> | undefined,
  signedOrders: ReadonlyMap<string, SignedOrderBinding>,
): OrderResult {
  const { dataObj, orderObj, ord, levels, execution, makerMatches } = unwrapOrderEnvelope(body);
  const expectation = order === undefined ? undefined : buildOrderExpectation(order);

  // Reject malformed or contradictory error signals across every wrapper level.
  const anyError =
    hasPresentError(body) ||
    hasPresentError(dataObj) ||
    hasPresentError(orderObj) ||
    hasPresentError(execution);
  directCheck(!anyError);

  const { bucket, raw: rawStatus } = collectStatuses(levels);
  const { settlementStatus, matched } = parseExecutionFlags(execution);

  // Must carry at least one explicit status signal.
  directCheck(bucket !== undefined || settlementStatus !== undefined);

  // Check cross-field status contradictions between order status and settlement status.
  if (bucket === 'rejected') {
    directCheck(
      settlementStatus === undefined ||
        settlementStatus === 'FAILED' ||
        settlementStatus === 'UNMATCHED',
    );
    directCheck(matched !== true);
  } else if (bucket === 'filled') {
    directCheck(
      settlementStatus === undefined ||
        settlementStatus === 'MATCHED' ||
        settlementStatus === 'MINED' ||
        settlementStatus === 'CONFIRMED',
    );
    directCheck(matched !== false);
  } else if (bucket === 'partial') {
    directCheck(
      settlementStatus === undefined ||
        settlementStatus === 'MATCHED' ||
        settlementStatus === 'MINED' ||
        settlementStatus === 'CONFIRMED',
    );
    directCheck(matched !== false);
  } else if (bucket === 'open') {
    directCheck(
      settlementStatus === undefined ||
        settlementStatus === 'UNMATCHED' ||
        settlementStatus === 'PENDING' ||
        settlementStatus === 'RETRYING' ||
        settlementStatus === 'DELAYED',
    );
    directCheck(matched !== true);
  } else if (bucket === 'canceled' || bucket === 'expired') {
    directCheck(
      settlementStatus === undefined ||
        (bucket === 'canceled' && settlementStatus === 'CANCELED') ||
        settlementStatus === 'UNMATCHED' ||
        (matched === true &&
          (settlementStatus === 'MATCHED' ||
            settlementStatus === 'MINED' ||
            settlementStatus === 'CONFIRMED')),
    );
  }

  // Always validate echoed identity before returning on rejected OR accepted/filled paths.
  validateEchoedIdentity(levels, expectedOwner, expectedOwnerId, expectation, {
    required: true,
    binding: order === undefined ? undefined : signedOrders.get(order.id),
  });

  const effectiveStatus: DirectOrderStatusBucket =
    bucket ??
    (settlementStatus === 'FAILED'
      ? 'rejected'
      : settlementStatus === 'CANCELED'
        ? 'canceled'
        : settlementStatus === 'MINED' ||
            settlementStatus === 'CONFIRMED' ||
            settlementStatus === 'MATCHED'
          ? 'filled'
          : 'open');

  if (effectiveStatus === 'rejected') {
    // Only a definitive rejection with no live orderId and zero fill evidence releases spend.
    directCheck(body.success !== true && body.ok !== true);
    directCheck(hasBlankOrNullOrderId(levels));
    directCheck(matched !== true);
    if (execution) {
      const totals = parseTotalsRaw(execution);
      if (totals !== null) assertZeroTotals(totals);
      assertNoExecutionTxRefs(execution);
    }
    directCheck(!makerMatches || makerMatches.length === 0);
    assertNoPositiveReportedFill(levels, execution);
    return { accepted: false };
  }

  directCheck(body.success !== false && body.ok !== false);
  const venueOrderId = validateConsistentOrderId(levels);
  directCheck(venueOrderId !== undefined);
  // A match that has not settled yet: the order is live, but there is no final fill to report.
  if (bucket === undefined && settlementStatus === 'RETRYING') {
    return { accepted: true, venueOrderId };
  }

  const fallbackSide =
    ord.side !== undefined && ord.side !== null ? parseStrictSide(ord.side) : undefined;
  const fill = reconcileFillEvidence(
    ord,
    levels,
    execution,
    makerMatches,
    venueOrderId,
    expectation,
    fallbackSide,
    effectiveStatus === 'canceled' || effectiveStatus === 'expired',
  );
  if (matched === false) directCheck(fill === null);

  if (effectiveStatus === 'open') {
    directCheck(fill === null);
    return { accepted: true, venueOrderId };
  }

  if (effectiveStatus === 'canceled' || effectiveStatus === 'expired') {
    validateRemainingZero(levels);
    if (!fill) {
      directCheck(
        matched !== true &&
          settlementStatus !== 'MATCHED' &&
          settlementStatus !== 'MINED' &&
          settlementStatus !== 'CONFIRMED',
      );
      assertNoPositiveReportedFill(levels, execution);
      return { accepted: false, venueOrderId };
    }
    if (expectation) directCheck(fill.sizeAtoms < expectation.shareAtomsVal);
    return {
      accepted: true,
      venueOrderId,
      fills: [{ fillId: fill.fillId, size: fill.size, price: fill.price }],
    };
  }

  if (effectiveStatus === 'partial') {
    directCheck(fill !== null);
    if (expectation) directCheck(fill.sizeAtoms < expectation.shareAtomsVal);
    return {
      accepted: true,
      venueOrderId,
      fills: [{ fillId: fill.fillId, size: fill.size, price: fill.price }],
    };
  }

  // effectiveStatus === 'filled'
  if (rawStatus === 'FILLED' || settlementStatus === 'MINED' || settlementStatus === 'CONFIRMED') {
    if (rawStatus === 'FILLED') {
      directCheck(fill !== null);
      validateRemainingZero(levels);
      if (expectation) directCheck(fill.sizeAtoms === expectation.shareAtomsVal);
    } else if (fill === null) {
      // MINED/CONFIRMED without matched fill evidence is never treated as a fill.
      directCheck(matched !== true);
      return { accepted: true, venueOrderId };
    }
  } else if (fill === null) {
    // status='MATCHED' without fill price/quantity evidence fails closed.
    throw Error('Invalid venue response');
  }

  if (!fill) return { accepted: true, venueOrderId };
  return {
    accepted: true,
    venueOrderId,
    fills: [{ fillId: fill.fillId, size: fill.size, price: fill.price }],
  };
}

/**
 * Zero-hop Limitless Base v3 simple CTF Exchange adapter for DirectSession.
 * Auto-discovers native `@predictefy/exec-core-node` `CtfOrderSigner` (ABI-validated) with
 * `ethers` fallback, wipes secret key material on `close()`, and fails closed on ambiguous
 * placement or cancellation receipts.
 */
export class LimitlessDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'limitless';
  readonly origin: string;
  readonly #now: () => number;
  readonly #expiration: number;
  #owner = '';
  #ownerId = 0;
  #apiKey = '';
  #scopedApiKey = '';
  #scopedSecret?: Buffer;
  #key = Buffer.alloc(32);
  #signingKey?: SigningKey;
  #native?: LimitlessNativeCtfOrderSigner;
  #owned = false;
  #closed = false;
  readonly #signedOrders = new Map<string, SignedOrderBinding>();

  constructor(options: LimitlessDirectAdapterOptions) {
    try {
      directCheck(directRecord(options));
      this.origin = directLimitlessOrigin(options.origin);
      this.#now = options.nowMs ?? Date.now;
      directCheck(typeof this.#now === 'function');
      const expiration = options.expiration ?? 0;
      directCheck(Number.isSafeInteger(expiration) && expiration >= 0);
      this.#expiration = expiration;
      directCheck(Number.isSafeInteger(options.ownerId) && options.ownerId > 0);
      this.#ownerId = options.ownerId;

      const hasApiKey = options.apiKey !== undefined;
      const hasScopedKey = options.scopedApiKey !== undefined;
      const hasScopedSecret = options.scopedApiSecret !== undefined;
      directCheck(hasScopedKey === hasScopedSecret);
      directCheck(hasApiKey || (hasScopedKey && hasScopedSecret));

      if (hasApiKey) {
        directCheck(typeof options.apiKey === 'string' && API_KEY_RE.test(options.apiKey));
        this.#apiKey = options.apiKey;
      }
      if (hasScopedKey && hasScopedSecret) {
        directCheck(
          typeof options.scopedApiKey === 'string' && API_KEY_RE.test(options.scopedApiKey),
        );
        directCheck(
          typeof options.scopedApiSecret === 'string' &&
            options.scopedApiSecret.length > 0 &&
            options.scopedApiSecret.length <= MAX_SCOPED_SECRET_LEN &&
            options.scopedApiSecret.length % 4 === 0 &&
            BASE64_RE.test(options.scopedApiSecret),
        );
        const decoded = Buffer.from(options.scopedApiSecret, 'base64');
        try {
          directCheck(decoded.length > 0 && decoded.toString('base64') === options.scopedApiSecret);
          this.#scopedSecret = decoded;
          this.#scopedApiKey = options.scopedApiKey;
        } catch (err) {
          decoded.fill(0);
          throw err;
        }
      }

      const expectedWallet =
        options.walletAddress === undefined
          ? undefined
          : (directCheck(
              typeof options.walletAddress === 'string' && isAddress(options.walletAddress),
            ),
            getAddress(options.walletAddress));

      if (options.signer !== undefined && options.signer !== false) {
        const signer = options.signer;
        directCheck(
          directRecord(signer) &&
            typeof signer.signOrder === 'function' &&
            typeof signer.close === 'function' &&
            signer.closed !== true &&
            typeof signer.address === 'string' &&
            isAddress(signer.address),
        );
        const signerAddr = getAddress(signer.address);
        if (expectedWallet !== undefined) directCheck(signerAddr === expectedWallet);
        if (options.privateKey !== undefined) {
          directCheck(
            typeof options.privateKey === 'string' && PRIVATE_KEY_HEX_RE.test(options.privateKey),
          );
          this.#key.write(options.privateKey.slice(-64), 'hex');
          const derived = getAddress(computeAddress(new SigningKey(this.#key)));
          directCheck(derived === signerAddr);
          this.#key.fill(0);
        }
        this.#owner = signerAddr;
        this.#native = signer;
        this.#owned = false;
      } else {
        directCheck(
          typeof options.privateKey === 'string' && PRIVATE_KEY_HEX_RE.test(options.privateKey),
        );
        this.#key.write(options.privateKey.slice(-64), 'hex');
        const signingKey = new SigningKey(this.#key);
        const derived = getAddress(computeAddress(signingKey));
        if (expectedWallet !== undefined) directCheck(derived === expectedWallet);
        this.#owner = derived;

        if (options.signer !== false) {
          const addon: LimitlessNativeAddonSurface | undefined = directNativeAddon();
          if (typeof addon?.CtfOrderSigner === 'function') {
            const keyBytes = Uint8Array.from(this.#key);
            let candidate: LimitlessNativeCtfOrderSigner | undefined;
            try {
              candidate = new addon.CtfOrderSigner(keyBytes);
              directCheck(
                directRecord(candidate) &&
                  typeof candidate.signOrder === 'function' &&
                  typeof candidate.close === 'function' &&
                  candidate.closed !== true &&
                  typeof candidate.address === 'string' &&
                  isAddress(candidate.address) &&
                  getAddress(candidate.address) === this.#owner,
              );
              this.#native = candidate;
              this.#owned = true;
              this.#key.fill(0);
            } catch (err) {
              if (candidate && typeof candidate.close === 'function') {
                try {
                  candidate.close();
                } catch {
                  // Best-effort cleanup of rejected native signer instance.
                }
              }
              throw err;
            } finally {
              keyBytes.fill(0);
            }
          }
        }
        if (!this.#native) {
          this.#signingKey = signingKey;
        }
      }
    } catch {
      this.close();
      throw Error('Invalid Limitless credentials or options');
    }
  }

  #authHeaders(method: 'POST' | 'DELETE', path: string, body: string): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    };
    if (this.#apiKey) headers['x-api-key'] = this.#apiKey;
    if (this.#scopedApiKey && this.#scopedSecret) {
      const scoped = buildLimitlessRequestHeadersWithSecretBuf(
        this.#scopedApiKey,
        this.#scopedSecret,
        method,
        path,
        body,
        this.#now,
      );
      Object.assign(headers, scoped);
    }
    return headers;
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Limitless adapter closed');
    try {
      directCheck(
        directRecord(order) &&
          directRecord(spec) &&
          directLimitlessId(order.id) &&
          directLimitlessId(order.marketId) &&
          SLUG_RE.test(order.marketId) &&
          directLimitlessId(order.outcomeId) &&
          (order.side === 'buy' || order.side === 'sell') &&
          Number.isSafeInteger(salt) &&
          salt > 0 &&
          spec.version === 1 &&
          spec.venue === 'limitless' &&
          spec.marketId === order.marketId &&
          spec.outcomeId === order.outcomeId &&
          spec.negRisk === false &&
          (spec.exchangeContract === null ||
            (isAddress(spec.exchangeContract) &&
              getAddress(spec.exchangeContract) === LIMITLESS_V3_SIMPLE_EXCHANGE)) &&
          Number.isSafeInteger(spec.feeRateBps) &&
          spec.feeRateBps >= 0 &&
          spec.feeRateBps <= 1_000,
      );
      if (spec.extra?.chainId !== undefined) {
        directCheck(spec.extra.chainId === LIMITLESS_BASE_CHAIN_ID);
      }
      const tokenId = parseDirectTokenId(order.outcomeId);
      if (spec.extra?.tokenId !== undefined && spec.extra.tokenId !== null) {
        directCheck(parseDirectTokenId(spec.extra.tokenId) === tokenId);
      }
      directCheck(
        typeof spec.tickSize === 'string' &&
          spec.tickSize.length <= MAX_RECEIPT_DECIMAL_LEN &&
          DECIMAL_RE.test(spec.tickSize) &&
          typeof spec.minOrderSize === 'string' &&
          spec.minOrderSize.length <= MAX_RECEIPT_DECIMAL_LEN &&
          DECIMAL_RE.test(spec.minOrderSize),
      );
      const tick = parseDecimalValue(spec.tickSize);
      const minSize = parseDecimalValue(spec.minOrderSize);
      directCheck(
        tick.units > 0n && compareScaled(tick, { units: 1n, scale: 0 }) < 0 && minSize.units > 0n,
      );
      const priceScaled = toScaledDecimal(order.price);
      const sizeScaled = toScaledDecimal(order.size);
      const tickAlignScale = Math.max(priceScaled.scale, tick.scale);
      directCheck(
        compareScaled(sizeScaled, minSize) >= 0 &&
          (priceScaled.units * pow10BigInt(tickAlignScale - priceScaled.scale)) %
            (tick.units * pow10BigInt(tickAlignScale - tick.scale)) ===
            0n,
      );

      if (this.#expiration > 0) {
        const nowSec = Math.floor(this.#now() / 1000);
        if (this.#closed) throw Error('Limitless adapter closed');
        directCheck(Number.isSafeInteger(nowSec) && this.#expiration > nowSec);
      }

      const rawOrder = buildLimitlessOrder({
        owner: this.#owner,
        tokenId,
        side: order.side,
        amount: order.size,
        price: order.price,
        feeRateBps: spec.feeRateBps,
        salt,
        expiration: this.#expiration,
      });
      const message = orderMessage(rawOrder);
      const digest = hashLimitlessOrder(message);

      let signature: string;
      if (this.#native) {
        const nativeOrder: LimitlessCtfOrderInput = {
          salt: String(rawOrder.salt),
          maker: rawOrder.maker,
          signer: rawOrder.signer,
          taker: rawOrder.taker,
          tokenId: rawOrder.tokenId,
          makerAmount: String(rawOrder.makerAmount),
          takerAmount: String(rawOrder.takerAmount),
          expiration: rawOrder.expiration,
          nonce: String(rawOrder.nonce),
          feeRateBps: String(rawOrder.feeRateBps),
          side: rawOrder.side,
          signatureType: rawOrder.signatureType,
        };
        const out = this.#native.signOrder(orderDomain, nativeOrder);
        if (this.#closed) throw Error('Limitless adapter closed');
        directCheck(
          directRecord(out) &&
            typeof out.digest === 'string' &&
            out.digest.toLowerCase() === digest.toLowerCase() &&
            typeof out.signature === 'string' &&
            typeof out.signer === 'string' &&
            isAddress(out.signer) &&
            getAddress(out.signer) === this.#owner,
        );
        verifyStrictEip2Signature(digest, out.signature, this.#owner);
        signature = out.signature;
      } else {
        if (this.#closed) throw Error('Limitless adapter closed');
        const signingKey = this.#signingKey;
        directCheck(signingKey !== undefined);
        signature = signingKey.sign(digest).serialized;
      }

      const price = Math.round(order.price * TOKEN_ATOM) / TOKEN_ATOM;
      const path = '/orders';
      const body = JSON.stringify({
        order: { ...rawOrder, price, signature },
        orderType: 'GTC',
        marketSlug: order.marketId,
        ownerId: this.#ownerId,
      });
      const headers = this.#authHeaders('POST', path, body);
      if (this.#closed) throw Error('Limitless adapter closed');
      this.#signedOrders.delete(order.id);
      if (this.#signedOrders.size >= MAX_TRACKED_SIGNED_ORDERS) {
        const oldest = this.#signedOrders.keys().next().value;
        if (oldest !== undefined) this.#signedOrders.delete(oldest);
      }
      this.#signedOrders.set(order.id, {
        salt: BigInt(rawOrder.salt),
        signatureLower: signature.toLowerCase(),
      });
      return { method: 'POST' as const, path, headers, body };
    } catch (err) {
      if (err instanceof Error && err.message === 'Limitless adapter closed') throw err;
      throw Error('Limitless order signing failed');
    }
  }

  parseOrder(response: VenueResponse, order?: Readonly<DirectOrder>): OrderResult {
    const { body, refused } = directRefusableReceipt(response);
    try {
      if (refused) {
        directCheck(body.order === undefined && (body.message != null || body.code != null));
        return { accepted: false };
      }
      return parseDirectLimitlessOrderReceipt(
        body,
        this.#owner,
        this.#ownerId,
        order,
        this.#signedOrders,
      );
    } catch {
      throw Error('Invalid venue response');
    }
  }

  signCancel(venueOrderId: string) {
    if (this.#closed) throw Error('Limitless adapter closed');
    try {
      directCheck(directLimitlessId(venueOrderId));
      const path = `/orders/${encodeURIComponent(venueOrderId)}`;
      const headers = this.#authHeaders('DELETE', path, '');
      if (this.#closed) throw Error('Limitless adapter closed');
      return { method: 'DELETE' as const, path, headers, body: '' };
    } catch (err) {
      if (err instanceof Error && err.message === 'Limitless adapter closed') throw err;
      throw Error('Limitless cancel signing failed');
    }
  }

  parseCancel(response: VenueResponse, venueOrderId?: string): boolean {
    // 409 means that the venue is still releasing the order, so it is not canceled yet.
    const { body: reply, refused } = directRefusableReceipt(response, [409]);
    try {
      const expectedId = venueOrderId === undefined ? undefined : parseDirectOrderId(venueOrderId);
      if (refused) {
        directCheck(reply.message != null && reply.reason !== 'UNKNOWN_ERROR');
        directCheck(reply.orderId === undefined || reply.orderId === expectedId);
        return false;
      }
      // The message answers our own request. Fields that the reply does have must still agree.
      const body = CANCELED_MESSAGES.has(reply.message)
        ? { orderId: expectedId, canceled: true, ...reply }
        : reply;
      const { dataObj, orderObj, levels, execution, makerMatches } = unwrapOrderEnvelope(body);
      const receiptId = validateConsistentOrderId(levels);
      directCheck(receiptId !== undefined);
      if (expectedId !== undefined) directCheck(receiptId === expectedId);

      // Validate echoed ownership fields when present.
      validateEchoedIdentity(levels, this.#owner, this.#ownerId, undefined);

      const hasError =
        hasPresentError(body) ||
        hasPresentError(dataObj) ||
        hasPresentError(orderObj) ||
        hasPresentError(execution);
      const { bucket } = collectStatuses(levels);
      const { settlementStatus, matched } = parseExecutionFlags(execution);

      const canceledFlag =
        body.canceled !== undefined
          ? (directCheck(typeof body.canceled === 'boolean'), body.canceled)
          : body.cancelled !== undefined
            ? (directCheck(typeof body.cancelled === 'boolean'), body.cancelled)
            : undefined;
      if (body.canceled !== undefined && body.cancelled !== undefined) {
        directCheck(typeof body.cancelled === 'boolean' && body.canceled === body.cancelled);
      }
      const successFlag =
        body.success !== undefined
          ? (directCheck(typeof body.success === 'boolean'), body.success)
          : undefined;
      const okFlag =
        body.ok !== undefined ? (directCheck(typeof body.ok === 'boolean'), body.ok) : undefined;

      const isCanceledStatus = bucket === 'canceled' || settlementStatus === 'CANCELED';
      if (bucket === 'canceled' && settlementStatus !== undefined) {
        directCheck(settlementStatus === 'CANCELED' || settlementStatus === 'UNMATCHED');
      }
      if (settlementStatus === 'CANCELED' && bucket !== undefined) {
        directCheck(bucket === 'canceled');
      }

      if (hasError) {
        directCheck(
          !isCanceledStatus && canceledFlag !== true && successFlag !== true && okFlag !== true,
        );
        return false;
      }

      if (canceledFlag === false || successFlag === false || okFlag === false) {
        directCheck(!isCanceledStatus);
        return false;
      }

      if (isCanceledStatus || canceledFlag === true) {
        if (bucket !== undefined && bucket !== 'canceled') {
          throw Error('Invalid venue response');
        }
        directCheck(
          settlementStatus === undefined ||
            settlementStatus === 'CANCELED' ||
            settlementStatus === 'UNMATCHED',
        );
        directCheck(matched !== true);
        if (execution) {
          const totals = parseTotalsRaw(execution);
          if (totals !== null) assertZeroTotals(totals);
          assertNoExecutionTxRefs(execution);
        }
        directCheck(!makerMatches || makerMatches.length === 0);
        assertNoPositiveReportedFill(levels, execution);
        validateRemainingZero(levels);
        return true;
      }

      if (bucket !== undefined || settlementStatus !== undefined) {
        return false;
      }

      throw Error('Invalid venue response');
    } catch {
      throw Error('Invalid venue response');
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#owner = '';
    this.#ownerId = 0;
    this.#apiKey = '';
    this.#scopedApiKey = '';
    this.#signedOrders.clear();
    this.#key.fill(0);
    this.#signingKey = undefined;
    this.#scopedSecret?.fill(0);
    this.#scopedSecret = undefined;
    const signer = this.#native;
    this.#native = undefined;
    const owned = this.#owned;
    this.#owned = false;
    try {
      if (owned) signer?.close();
    } catch {
      throw Error('Limitless signer close failed');
    }
  }
}
