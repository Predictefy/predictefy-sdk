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
// never guess a signing domain. feeRateBps is read from the user's own Limitless profile like the
// vendored client (rank fee, default 100). NOTE: the internal execution route requires 300 for its
// backend; a fee mismatch is a SAFE rejection here (the venue rejects the signed order; no funds move).
import { createHmac } from 'node:crypto';
import { TypedDataEncoder, Wallet, getAddress, isAddress } from 'ethers';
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

const DEFAULT_LIMITLESS_BASE_URL = 'https://api.limitless.exchange';
const DEFAULT_FEE_RATE_BPS = 100; // vendored client default when the profile omits a rank fee.
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const TOKEN_ATOM = 1_000_000; // USDC + share atom scale on Base (6 decimals).
const ATOM_BIG = BigInt(TOKEN_ATOM);
const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const TOKEN_ID_RE = /^\d+$/;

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
  tradeType?: string;
  marketType?: string;
  status?: string;
  expired?: boolean;
  venue?: { exchange?: string; adapter?: string | null };
  tokens?: { yes?: string; no?: string };
}

interface LimitlessProfileResponse {
  id?: number;
  rank?: { feeRateBps?: number };
}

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

type LimitlessTradingCredentials = LimitlessVenueCredentials & {
  privateKey: string;
  apiKey: string;
};

type LimitlessScopedCredentials = LimitlessVenueCredentials & {
  scopedApiKey: string;
  scopedApiSecret: string;
};

/** Build scoped-token HMAC headers locally; the secret itself is never put on the wire. */
export function buildLimitlessRequestHeaders(args: {
  credentials: Pick<LimitlessScopedCredentials, 'scopedApiKey' | 'scopedApiSecret'>;
  method: string;
  path: string;
  body?: string;
  clock?: () => number;
}): Record<string, string> {
  const timestamp = new Date((args.clock ?? Date.now)()).toISOString();
  const method = args.method.toUpperCase();
  const body = args.body ?? '';
  const canonical = `${timestamp}\n${method}\n${args.path}\n${body}`;
  const signature = createHmac('sha256', Buffer.from(args.credentials.scopedApiSecret, 'base64'))
    .update(canonical)
    .digest('base64');
  return {
    'lmts-api-key': args.credentials.scopedApiKey,
    'lmts-timestamp': timestamp,
    'lmts-signature': signature,
  };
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
  if (atoms > BigInt(Number.MAX_SAFE_INTEGER)) throw validation(`Limitless ${label} exceeds range`);
  return Number(atoms);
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
  if (wallet.address !== checkedAddress(order.maker, 'maker')) {
    throw validation('Limitless order maker does not match the signing private key');
  }
  const message = orderMessage(order);
  return {
    orderHash: TypedDataEncoder.hash(orderDomain, orderTypes, message),
    signature: await wallet.signTypedData(orderDomain, orderTypes, message),
  };
}

/** Client-side signer and venue-direct REST client for Limitless's Base CTF order book. */
export class LimitlessAccountClient {
  private readonly volume: VenueVolumeSink;
  private readonly credentials?: LimitlessVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly clock: () => number;
  private readonly salt: () => number;
  private readonly profileByAddress = new Map<string, { id: number; feeRateBps: number }>();
  private wallet?: Wallet;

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
    this.credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.baseUrl = (opts.baseUrl ?? DEFAULT_LIMITLESS_BASE_URL).replace(/\/+$/, '');
    this.clock = opts.clock ?? Date.now;
    // Salt only needs uniqueness, not secrecy; ported from the vendored delegated flow's formula.
    this.salt = opts.salt ?? (() => Date.now() * 1000 + Math.floor(Math.random() * 1000));
  }

  /** Build, sign, and submit a normalized GTC limit order directly to Limitless. */
  async createOrder(params: LimitlessCreateOrderParams): Promise<LimitlessOrder> {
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

    const credentials = this.requireCredentials();
    const wallet = this.requireWallet(credentials);
    const slug = this.checkedSlug(params.marketId);
    const market = await this.loadSimpleMarket(slug, credentials);
    if (params.outcomeId !== market.tokens.yes && params.outcomeId !== market.tokens.no) {
      throw validation('Limitless outcomeId is not a token of the requested market');
    }
    const profile = await this.resolveProfile(wallet.address, credentials);

    const order = buildLimitlessOrder({
      owner: wallet.address,
      tokenId: params.outcomeId,
      side: params.side,
      amount: params.amount,
      price: params.price,
      feeRateBps: profile.feeRateBps,
      salt: params.salt ?? this.salt(),
      expiration: params.expiration ?? 0,
    });
    const signed = await signLimitlessOrder(credentials.privateKey, order);
    const price = Math.round(params.price * TOKEN_ATOM) / TOKEN_ATOM; // 6dp reference (unsigned)
    const body = {
      order: { ...order, price, signature: signed.signature },
      orderType: 'GTC',
      marketSlug: slug,
      ownerId: profile.id,
    };
    const write = fetchVenueJson<LimitlessPlaceResponse>(this.fetchImpl, `${this.baseUrl}/orders`, {
      method: 'POST',
      headers: this.tradingHeaders(credentials),
      body: JSON.stringify(body),
      // Never replay a signed order to another origin.
      redirect: 'error',
    });
    const raw = await orderWrite(write, `check your orders on market ${slug}`);
    const confirmed = this.confirmPlaced(raw, order, signed.signature);
    // 2026-12-02: one placed observation after the venue accepts; never changes this result.
    this.volume.placed({
      instrumentId: params.marketId,
      outcomeId: params.outcomeId,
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
      outcomeId: params.outcomeId,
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
    const credentials = this.requireCredentials();
    this.requireWallet(credentials);
    const id = orderId?.trim();
    if (!id) throw validation('Limitless cancelOrder requires an order id');
    const raw = await fetchVenueJson<LimitlessPlaceResponse | undefined>(
      this.fetchImpl,
      `${this.baseUrl}/orders/${encodeURIComponent(id)}`,
      { method: 'DELETE', headers: this.tradingHeaders(credentials), redirect: 'error' },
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
    return this.fetchMarketOrders(marketId);
  }

  /** Fetch terminal orders for one market. The REST API cannot list them across every market. */
  async fetchClosedOrders(marketId?: string): Promise<AccountOpenOrderRow[]> {
    return this.fetchMarketOrders(marketId, ['MATCHED', 'CANCELED', 'UNMATCHED']);
  }

  /** Fetch all documented statuses for one market. A missing slug remains honestly unsupported. */
  async fetchAllOrders(marketId?: string): Promise<AccountOpenOrderRow[]> {
    return this.fetchMarketOrders(marketId, ['LIVE', 'MATCHED', 'CANCELED', 'UNMATCHED']);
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
    return Boolean(this.credentials?.scopedApiKey && this.credentials.scopedApiSecret);
  }

  private tradingHeaders(credentials: LimitlessTradingCredentials): Record<string, string> {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-api-key': credentials.apiKey,
    };
  }

  private requireCredentials(): LimitlessTradingCredentials {
    if (this.credentials?.privateKey && this.credentials.apiKey) {
      return this.credentials as LimitlessTradingCredentials;
    }
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: 'Limitless privateKey and apiKey are required for client-side trading',
      retryable: false,
      exchange: 'Limitless',
    });
  }

  private requireReadCredentials(): LimitlessScopedCredentials {
    if (this.credentials?.scopedApiKey && this.credentials.scopedApiSecret) {
      return this.credentials as LimitlessScopedCredentials;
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

  private requireWallet(credentials: LimitlessTradingCredentials): Wallet {
    if (this.wallet) return this.wallet;
    let wallet: Wallet;
    try {
      wallet = new Wallet(normalizePrivateKey(credentials.privateKey));
    } catch {
      throw validation('Limitless privateKey is invalid');
    }
    if (
      credentials.walletAddress &&
      credentials.walletAddress.toLowerCase() !== wallet.address.toLowerCase()
    ) {
      throw unsupported(
        'smart-wallet signing',
        'this path signs EOA orders only (maker == signer); a differing walletAddress implies a smart wallet',
      );
    }
    this.wallet = wallet;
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
    statuses: Array<'LIVE' | 'MATCHED' | 'CANCELED' | 'UNMATCHED'> = [],
  ): Promise<AccountOpenOrderRow[]> {
    if (!marketId?.trim()) return this.ownerOrdersRequireSlug();
    const slug = this.checkedSlug(marketId);
    const path = `/markets/${encodeURIComponent(slug)}/user-orders`;
    const query = new URLSearchParams();
    for (const status of statuses) query.append('statuses', status);
    const signedPath = query.size > 0 ? `${path}?${query.toString()}` : path;
    const raw = await this.read<LimitlessOwnerOrdersResponse>(signedPath);
    if (!Array.isArray(raw?.orders)) {
      throw invalidResponse('Limitless user-orders response omitted the required orders array');
    }
    return normalizeLimitlessOpenOrders(raw as Record<string, unknown>, 'owner', slug);
  }

  private read<T>(path: string): Promise<T> {
    const credentials = this.requireReadCredentials();
    return fetchVenueJson<T>(this.fetchImpl, `${this.baseUrl}${path}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...buildLimitlessRequestHeaders({
          credentials,
          method: 'GET',
          path,
          clock: this.clock,
        }),
      },
      // Never follow a credential-bearing read to another origin.
      redirect: 'error',
    });
  }

  /** Fetch the market and prove it is an armed v3 simple CLOB market before we sign anything. */
  private async loadSimpleMarket(
    slug: string,
    credentials: LimitlessTradingCredentials,
  ): Promise<{ tokens: { yes: string; no: string } }> {
    const market = await fetchVenueJson<LimitlessMarketResponse>(
      this.fetchImpl,
      `${this.baseUrl}/markets/${encodeURIComponent(slug)}`,
      { method: 'GET', headers: this.tradingHeaders(credentials), redirect: 'error' },
    );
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
    if (!exchange || exchange.toLowerCase() !== LIMITLESS_V3_SIMPLE_EXCHANGE.toLowerCase()) {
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
      !TOKEN_ID_RE.test(no)
    ) {
      throw invalidResponse('Limitless market did not return CLOB token ids');
    }
    return { tokens: { yes, no } };
  }

  /** Resolve the caller's own Limitless profile id and rank fee (ported from the vendored client). */
  private async resolveProfile(
    address: string,
    credentials: LimitlessTradingCredentials,
  ): Promise<{ id: number; feeRateBps: number }> {
    const key = address.toLowerCase();
    const cached = this.profileByAddress.get(key);
    if (cached) return cached;
    const profile = await fetchVenueJson<LimitlessProfileResponse>(
      this.fetchImpl,
      `${this.baseUrl}/profiles/public/${address}`,
      { method: 'GET', headers: this.tradingHeaders(credentials), redirect: 'error' },
    );
    const id = profile?.id;
    if (typeof id !== 'number' || !Number.isFinite(id)) {
      throw invalidResponse(`Limitless could not resolve a profile id for ${address}`);
    }
    const fee = profile?.rank?.feeRateBps;
    const feeRateBps =
      typeof fee === 'number' && Number.isInteger(fee) && fee >= 0 && fee <= 1_000
        ? fee
        : DEFAULT_FEE_RATE_BPS;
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
