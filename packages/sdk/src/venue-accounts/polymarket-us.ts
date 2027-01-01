import { createPrivateKey, createPublicKey, sign as edSign, type KeyObject } from 'node:crypto';
import type {
  DirectOrder,
  OrderResult,
  VenueDirectAdapter,
} from '../direct-transport/direct-session.js';
import type { Fill } from '../direct-transport/direct-wal.js';
import type { MarketExecutionSpec } from '../direct-transport/market-spec.js';
import type { VenueResponse } from '../direct-transport/warm-pool.js';
import { validId } from '../direct-transport/wal-state.js';
import {
  check as directCheck,
  nativeAddon as directNativeAddon,
  quantity as directQuantity,
  receipt as directReceipt,
  record as directRecord,
  type PolymarketUsSigner as PolymarketUsNativeSigner,
} from '../direct-transport/adapters/shared.js';
import { NetworkError, NotSupportedError, PredictefyError, ValidationError } from '../errors.js';
import type { AccountBalanceRow, AccountFillRow, AccountPositionRow } from '../account/types.js';
import type {
  PolymarketUsCreateOrderParams,
  PolymarketUsOrder,
  PolymarketUsVenueCredentials,
} from './types.js';
import {
  fetchPmusOpenOrders,
  fetchPmusOrder,
  resolvePmusTimeInForce,
  type PmusReadTransport,
  type PolymarketUsFillsOptions,
  type PolymarketUsOpenOrdersOptions,
  type PolymarketUsPositionsOptions,
  type PolymarketUsReadOptions,
} from './pmus-order-reads.js';
import { fetchPmusBalances, fetchPmusFills, fetchPmusPositions } from './pmus-portfolio-reads.js';
import { accountBaseUrl, fetchVenueJson, orderWrite, resolveFetch } from './shared.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

// Authenticated Polymarket US REST origin. Public gateway reads are out of scope.
const DEFAULT_POLYMARKET_US_API_URL = 'https://api.polymarket.us';
const DEFAULT_MAX_CACHED_ORDERS = 4_096;
const MAX_PENDING_SLUGS = 64;

// Long-side price convention constants, ported from verified Polymarket US behavior.
const POLYMARKET_US_MIN_PRICE = 0.01;
const POLYMARKET_US_MAX_PRICE = 0.99;
const POLYMARKET_US_TICK_SIZE = 0.001;
const POLYMARKET_US_PRICE_DECIMALS = 3;
const POLYMARKET_US_PRICE_SCALE = 1_000;
const SURROGATE_RE = /\p{Cs}/u;
const MIN_ORDER_SIZE_RE = /^\d+(?:\.\d+)?$/;
const TICK_SIZE_RE = /^0+\.\d{1,3}0*$/;
const API_KEY_ID_RE = /^[!-~]{1,256}$/;

// PKCS8 DER prefix for a raw 32-byte Ed25519 seed (OID 1.3.101.112 + OCTET STRING).
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// The four Polymarket US order intents = side (buy/sell) x book side (long/short).
type PolymarketUsOrderIntent =
  | 'ORDER_INTENT_BUY_LONG'
  | 'ORDER_INTENT_SELL_LONG'
  | 'ORDER_INTENT_BUY_SHORT'
  | 'ORDER_INTENT_SELL_SHORT';

type PolymarketUsTimeInForce =
  | 'TIME_IN_FORCE_GOOD_TILL_CANCEL'
  | 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL'
  | 'TIME_IN_FORCE_FILL_OR_KILL';

// Prices are always quoted long-side (USD Amount), even for short orders.
interface WireAmount {
  value: string;
  currency: 'USD';
}

// Only the create response field this path reads. Full SDK shapes are not needed.
interface CreateOrderResponse {
  id?: string;
}

interface CachedOrderSlug {
  readonly orderId: string;
  slug: string;
  older?: CachedOrderSlug;
  newer?: CachedOrderSlug;
}

interface OrderForCancel {
  slug: string;
  order: PolymarketUsOrder;
}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange: 'PolymarketUS',
  });
}

function isLongIntent(intent: PolymarketUsOrderIntent): boolean {
  return intent === 'ORDER_INTENT_BUY_LONG' || intent === 'ORDER_INTENT_SELL_LONG';
}

/** Reject (never clamp) prices outside the venue's [0.01, 0.99] long-side band. */
function validatePriceBounds(price: number): void {
  if (!Number.isFinite(price)) {
    throw validation(`Polymarket US price must be a finite number, got: ${price}`);
  }
  if (price < POLYMARKET_US_MIN_PRICE || price > POLYMARKET_US_MAX_PRICE) {
    throw validation(
      `Polymarket US price ${price} is out of bounds [${POLYMARKET_US_MIN_PRICE}, ${POLYMARKET_US_MAX_PRICE}]`,
    );
  }
}

// Round once in integer thousandths on the long book. A short buy is a long ask.
function limitAmount(
  intent: PolymarketUsOrderIntent,
  price: number,
  tickSize = POLYMARKET_US_TICK_SIZE,
): WireAmount {
  validatePriceBounds(price);
  const scale = POLYMARKET_US_PRICE_SCALE;
  const step = Math.round(tickSize * scale);
  if (!Number.isSafeInteger(step) || step <= 0 || step >= scale || step / scale !== tickSize) {
    throw validation('Polymarket US tick size must be a positive multiple of 0.001 below 1');
  }
  const long = isLongIntent(intent);
  const buy = intent === 'ORDER_INTENT_BUY_LONG' || intent === 'ORDER_INTENT_BUY_SHORT';
  let units = Math.round(((long ? price : 1 - price) * scale) / step) * step;
  // Compare in the caller's outcome so an exact tick survives binary float drift.
  const quoted = (long ? units : scale - units) / scale;
  if (buy ? quoted > price : quoted < price) units += buy === long ? -step : step;
  const longPrice = units / scale;
  validatePriceBounds(longPrice);
  return { value: longPrice.toFixed(POLYMARKET_US_PRICE_DECIMALS), currency: 'USD' };
}

/** Recover the user-facing side price from a long-side price. */
function fromLongSidePrice(intent: PolymarketUsOrderIntent, longPrice: number): number {
  validatePriceBounds(longPrice);
  if (isLongIntent(intent)) return longPrice;
  // Remove float drift from the complement so 1 - 0.9 reads as 0.1.
  const userPrice = Number((1 - longPrice).toFixed(15));
  validatePriceBounds(userPrice);
  return userPrice;
}

/** Map side + `${slug}:long|:short` outcome onto the venue's market slug and order intent. */
function resolveIntent(
  params: Pick<PolymarketUsCreateOrderParams, 'marketId' | 'side' | 'outcomeId'>,
): {
  slug: string;
  intent: PolymarketUsOrderIntent;
} {
  const slug = params.marketId;
  if (!slug) throw validation('Polymarket US marketId (market slug) is required');
  if (params.side !== 'buy' && params.side !== 'sell') {
    throw validation('Polymarket US order side must be buy or sell');
  }
  const outcomeId = params.outcomeId;
  let isShort: boolean;
  if (
    typeof outcomeId === 'string' &&
    outcomeId.startsWith(slug) &&
    outcomeId.charCodeAt(slug.length) === 58
  ) {
    const suffixLen = outcomeId.length - slug.length;
    if (suffixLen === 5 && outcomeId.endsWith(':long')) {
      isShort = false;
    } else if (suffixLen === 6 && outcomeId.endsWith(':short')) {
      isShort = true;
    } else {
      throw validation('Polymarket US outcomeId must be "<marketId>:long" or "<marketId>:short"');
    }
  } else {
    throw validation('Polymarket US outcomeId must be "<marketId>:long" or "<marketId>:short"');
  }

  let intent: PolymarketUsOrderIntent;
  if (params.side === 'buy') {
    intent = isShort ? 'ORDER_INTENT_BUY_SHORT' : 'ORDER_INTENT_BUY_LONG';
  } else {
    intent = isShort ? 'ORDER_INTENT_SELL_SHORT' : 'ORDER_INTENT_SELL_LONG';
  }
  return { slug, intent };
}

function limitBody(
  slug: string,
  intent: PolymarketUsOrderIntent,
  priceAmount: WireAmount,
  quantity: number,
  tif: PolymarketUsTimeInForce = 'TIME_IN_FORCE_GOOD_TILL_CANCEL',
) {
  return {
    marketSlug: slug,
    intent,
    type: 'ORDER_TYPE_LIMIT',
    price: priceAmount,
    quantity,
    tif,
    // Truthful for SDK-placed orders: never manually clicked.
    manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
  };
}

function ed25519PrivateKey(secretKey: string, strict = false): KeyObject {
  const decoded = Buffer.from(secretKey, 'base64');
  let der: Buffer | undefined;
  try {
    if (decoded.length !== 32 && decoded.length !== 64) {
      throw validation(
        'Polymarket US secretKey must base64-decode to a 32- or 64-byte Ed25519 key',
      );
    }
    if (strict) directCheck(decoded.toString('base64') === secretKey);
    der = Buffer.allocUnsafe(48);
    ED25519_PKCS8_PREFIX.copy(der, 0);
    decoded.copy(der, 16, 0, 32);
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    // Rust also verifies the public half of a supplied keypair.
    if (strict && decoded.length === 64) {
      const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
      directCheck(spki.subarray(-32).equals(decoded.subarray(32)));
    }
    return key;
  } finally {
    decoded.fill(0);
    der?.fill(0);
  }
}

function unsupported(verb: string, reason: string): NotSupportedError {
  return new NotSupportedError({
    status: 501,
    code: 'NOT_SUPPORTED',
    message: `Polymarket US ${verb} is not supported: ${reason}`,
    retryable: false,
    exchange: 'PolymarketUS',
  });
}

function buildPolymarketUsAuthHeadersWithKey(
  keyId: string,
  signingKey: KeyObject,
  method: string,
  path: string,
  timestamp: number,
): Record<string, string> {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw validation('Polymarket US timestamp must be a non-negative integer in milliseconds');
  }
  const ts = String(timestamp);
  const message = Buffer.from(`${ts}${method}${path}`, 'utf8');
  const signature = edSign(null, message, signingKey).toString('base64');
  return {
    'X-PM-Access-Key': keyId,
    'X-PM-Timestamp': ts,
    'X-PM-Signature': signature,
  };
}

/**
 * Build the exact Polymarket US request-auth headers. Ported byte-for-byte from the official
 * client: message = `${timestamp}${METHOD}${pathname}`, Ed25519-signed with the base64 secret
 * key (64-byte keys use their first 32 bytes as the seed), signature base64-encoded. Signing is
 * local; only these three headers ever leave the process.
 */
export function buildPolymarketUsAuthHeaders(
  keyId: string,
  secretKey: string,
  method: string,
  path: string,
  timestamp: number,
): Record<string, string> {
  return buildPolymarketUsAuthHeadersWithKey(
    keyId,
    ed25519PrivateKey(secretKey),
    method,
    path,
    timestamp,
  );
}

export type {
  PolymarketUsFillsOptions,
  PolymarketUsOpenOrdersOptions,
  PolymarketUsPositionsOptions,
  PolymarketUsReadOptions,
} from './pmus-order-reads.js';

/** Client-side Ed25519 signer and venue-direct REST trader for Polymarket US limit orders. */
export class PolymarketUsAccountClient {
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: PolymarketUsVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  readonly #baseUrl: string;
  readonly #origin: string;
  #signingKey?: KeyObject;
  #signingSecretKey?: string;
  private readonly clock: () => number;
  private readonly maxCachedOrders: number;
  // orderId -> marketSlug. Cancel needs the slug, which cancelOrder(orderId) does not carry.
  private readonly slugByOrderId = new Map<string, CachedOrderSlug>();
  private readonly ordersById = new Map<string, PolymarketUsOrder>();
  // Link entries so eviction can reach the oldest entry directly without a Map iterator.
  private oldestCachedOrder?: CachedOrderSlug;
  private newestCachedOrder?: CachedOrderSlug;

  constructor(
    opts: {
      credentials?: PolymarketUsVenueCredentials;
      fetchImpl?: typeof fetch;
      baseUrl?: string;
      clock?: () => number;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
      /** Maximum number of locally cached orders. Defaults to 4,096. */
      maxCachedOrders?: number;
    } = {},
  ) {
    const { maxCachedOrders } = opts;
    const max = maxCachedOrders === undefined ? DEFAULT_MAX_CACHED_ORDERS : maxCachedOrders;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) {
      throw new RangeError('maxCachedOrders must be a positive integer');
    }
    this.maxCachedOrders = max;
    this.volume = new VenueVolumeSink('polymarket-us', opts);
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    // Refuse plain HTTP and URL credentials before a signed header can be sent to that origin.
    this.#baseUrl = accountBaseUrl(opts.baseUrl ?? DEFAULT_POLYMARKET_US_API_URL);
    this.#origin = new URL(this.#baseUrl).origin;
    this.clock = opts.clock ?? Date.now;
  }

  /** Sign locally and submit a normalized limit order directly to Polymarket US. */
  async createOrder(params: PolymarketUsCreateOrderParams): Promise<PolymarketUsOrder> {
    if (params.type !== 'limit') {
      throw unsupported(
        'market orders',
        'the official market shape sizes orders with a cash field this path never sets; ' +
          'contract-quantity market orders are unproven',
      );
    }
    if (params.price === undefined) throw validation('Polymarket US limit orders require a price');
    const tif = resolvePmusTimeInForce('PolymarketUS', params.timeInForce, 'Polymarket US');
    const credentials = this.requireCredentials();
    const { slug, intent } = resolveIntent(params);
    const quantity = this.checkedQuantity(params.amount);

    const priceAmount = limitAmount(intent, params.price, params.tickSize);

    const body = limitBody(slug, intent, priceAmount, quantity, tif.wire);

    // The request carries no client order id, so a repeated call is always a second order.
    const write = this.authedJson<CreateOrderResponse | undefined>(
      'POST',
      '/v1/orders',
      credentials,
      body,
    );
    // An order that filled at once is not in the open orders list, so that list alone proves nothing.
    const res = await orderWrite(
      write,
      `check your open orders, fills and order history on market ${slug}`,
    );
    const id = typeof res?.id === 'string' ? res.id : '';
    if (!id) {
      throw new NetworkError({
        status: 0,
        code: 'INVALID_RESPONSE',
        message: 'Polymarket US order response did not contain an order id',
        retryable: false,
        exchange: 'PolymarketUS',
      });
    }

    const immediate = tif.short === 'IOC' || tif.short === 'FOK';
    const order: PolymarketUsOrder = {
      id,
      marketId: slug,
      outcomeId: params.outcomeId,
      side: params.side,
      type: 'limit',
      price: params.price,
      amount: quantity,
      status: immediate ? 'pending' : 'open',
      filled: 0,
      remaining: immediate ? 0 : quantity,
      timestamp: this.clock(),
    };
    // Immediate orders cannot rest on the book; do not cache them as open orders.
    if (!immediate) this.cacheOrder(id, slug, order);
    // 2026-12-02: one placed observation after the venue accepts; never changes this result.
    this.volume.placed({
      instrumentId: slug,
      outcomeId: params.outcomeId,
      orderId: id,
      quantity: sdkVolumeAmount(quantity, 'contract'),
      limitPrice: sdkVolumeAmount(params.price, 'USD/contract', 'USD'),
      side: params.side,
      orderType: 'limit',
      timeInForce: tif.short,
    });
    return order;
  }

  /** Cancel an open order. Supplies the SDK-required marketSlug from cache or a venue lookup. */
  async cancelOrder(orderId: string): Promise<PolymarketUsOrder> {
    if (!orderId) throw validation('Polymarket US orderId is required');
    // The URL parser resolves a dot segment, so the signed request would hit another endpoint.
    if (orderId === '.' || orderId === '..') throw validation('Polymarket US orderId is invalid');
    const credentials = this.requireCredentials();
    const { slug, order } =
      this.getCachedOrder(orderId) ?? (await this.loadOrderForCancel(orderId, credentials));

    await this.authedJson<Record<string, never>>(
      'POST',
      `/v1/order/${encodeURIComponent(orderId)}/cancel`,
      credentials,
      { marketSlug: slug },
    );

    const canceled: PolymarketUsOrder = {
      ...order,
      id: orderId,
      status: 'canceled',
      remaining: 0,
      timestamp: this.clock(),
    };
    this.cacheOrder(orderId, slug, canceled);
    // 2026-12-02: report the observed state after the venue confirms the cancel.
    this.volume.state({
      orderId,
      orderState: 'cancelled',
      instrumentId: slug,
      outcomeId: null,
    });
    return canceled;
  }

  async buildOrder(_params: PolymarketUsCreateOrderParams): Promise<never> {
    throw unsupported('buildOrder', 'createOrder signs and submits atomically in-process');
  }
  async submitOrder(_built: unknown): Promise<never> {
    throw unsupported('submitOrder', 'detached signed artifacts are intentionally not exposed');
  }
  fetchOrder(orderId: string, opts?: PolymarketUsReadOptions): Promise<PolymarketUsOrder> {
    return fetchPmusOrder(this.readTransport(), orderId, opts);
  }
  refreshOrderStatus(orderId: string, opts?: PolymarketUsReadOptions): Promise<PolymarketUsOrder> {
    return fetchPmusOrder(this.readTransport(), orderId, opts);
  }
  fetchOpenOrders(
    marketId?: string | PolymarketUsOpenOrdersOptions,
    opts?: PolymarketUsOpenOrdersOptions,
  ): Promise<PolymarketUsOrder[]> {
    return fetchPmusOpenOrders(this.readTransport(), marketId, opts);
  }
  async fetchClosedOrders(): Promise<never> {
    throw unsupported('fetchClosedOrders', 'Polymarket US exposes open orders and activity fills');
  }
  async fetchAllOrders(): Promise<never> {
    throw unsupported('fetchAllOrders', 'Polymarket US exposes open orders and activity fills');
  }
  fetchFills(opts?: PolymarketUsFillsOptions): Promise<AccountFillRow[]> {
    return fetchPmusFills(this.readTransport(), opts);
  }
  fetchMyTrades(opts?: PolymarketUsFillsOptions): Promise<AccountFillRow[]> {
    return fetchPmusFills(this.readTransport(), opts);
  }
  fetchPositions(opts?: PolymarketUsPositionsOptions): Promise<AccountPositionRow[]> {
    return fetchPmusPositions(this.readTransport(), opts);
  }
  fetchBalances(opts?: PolymarketUsReadOptions): Promise<AccountBalanceRow[]> {
    return fetchPmusBalances(this.readTransport(), opts);
  }
  fetchBalance(opts?: PolymarketUsReadOptions): Promise<AccountBalanceRow[]> {
    return fetchPmusBalances(this.readTransport(), opts);
  }
  private readTransport(): PmusReadTransport {
    return {
      venue: 'polymarket_us',
      exchange: 'PolymarketUS',
      label: 'Polymarket US',
      clock: this.clock,
      resolveCredentials: (override) =>
        override !== undefined
          ? { credentials: this.requireCredentials(override), transient: true }
          : { credentials: this.requireCredentials(), transient: false },
      request: (method, path, credentials, body) =>
        this.authedJson(method, path, credentials, body),
      onOrderLoaded: (id, slug, order) => this.cacheOrder(id, slug, order),
    };
  }

  /** Sign the request path and POST/GET JSON directly to the authenticated Polymarket US origin. */
  private async authedJson<T>(
    method: string,
    path: string,
    credentials: PolymarketUsVenueCredentials,
    body?: unknown,
  ): Promise<T> {
    // Sign the exact pathname we fetch, matching the official client (query excluded).
    let urlString: string;
    let pathname: string;
    if (
      path.startsWith('/') &&
      !path.includes('?') &&
      !path.includes('#') &&
      !path.includes('/.') &&
      !path.includes('\\')
    ) {
      urlString = `${this.#origin}${path}`;
      pathname = path;
    } else {
      const url = new URL(path, this.#baseUrl);
      urlString = url.toString();
      pathname = url.pathname;
    }
    const currentSecret = credentials.secretKey;
    const isConfigured = credentials === this.#credentials;
    let signingKey = isConfigured ? this.#signingKey : undefined;
    if (!signingKey || (isConfigured && this.#signingSecretKey !== currentSecret)) {
      signingKey = ed25519PrivateKey(currentSecret);
      if (isConfigured) {
        this.#signingKey = signingKey;
        this.#signingSecretKey = currentSecret;
      }
    }
    const authHeaders = buildPolymarketUsAuthHeadersWithKey(
      credentials.keyId,
      signingKey,
      method,
      pathname,
      this.clock(),
    );
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
      'X-PM-Access-Key': authHeaders['X-PM-Access-Key']!,
      'X-PM-Timestamp': authHeaders['X-PM-Timestamp']!,
      'X-PM-Signature': authHeaders['X-PM-Signature']!,
    };
    return fetchVenueJson<T>(this.fetchImpl, urlString, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      // Never forward Polymarket US signed auth headers across an origin redirect.
      redirect: 'error',
    });
  }

  private requireCredentials(
    override?: PolymarketUsVenueCredentials,
  ): PolymarketUsVenueCredentials {
    const creds = override ?? this.#credentials;
    if (!creds?.keyId || !creds?.secretKey) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'Polymarket US keyId and secretKey are required for client-side trading',
        retryable: false,
        exchange: 'PolymarketUS',
      });
    }
    return creds;
  }

  private checkedQuantity(amount: number): number {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw validation('Polymarket US order amount must be a positive number of contracts');
    }
    if (amount > Number.MAX_SAFE_INTEGER) {
      throw validation('Polymarket US order amount must fit the safe number range');
    }
    return amount;
  }

  private getCachedOrder(orderId: string): OrderForCancel | undefined {
    const entry = this.slugByOrderId.get(orderId);
    const order = this.ordersById.get(orderId);
    if (!entry || !order) return undefined;

    if (entry !== this.newestCachedOrder) {
      this.cacheOrder(orderId, entry.slug, order);
    }
    return { slug: entry.slug, order };
  }

  private cacheOrder(orderId: string, slug: string, order: PolymarketUsOrder): void {
    const cached = this.slugByOrderId.get(orderId);
    if (cached === this.newestCachedOrder && cached !== undefined) {
      cached.slug = slug;
      this.ordersById.set(orderId, order);
      return;
    }
    if (cached) {
      this.removeCachedOrder(cached);
    } else if (this.slugByOrderId.size === this.maxCachedOrders && this.oldestCachedOrder) {
      this.removeCachedOrder(this.oldestCachedOrder);
    }

    const entry = cached ?? { orderId, slug };
    entry.slug = slug;
    entry.older = this.newestCachedOrder;
    entry.newer = undefined;
    if (this.newestCachedOrder) this.newestCachedOrder.newer = entry;
    else this.oldestCachedOrder = entry;
    this.newestCachedOrder = entry;

    this.slugByOrderId.set(orderId, entry);
    this.ordersById.set(orderId, order);
  }

  private removeCachedOrder({ orderId, older, newer }: CachedOrderSlug): void {
    if (older) older.newer = newer;
    else this.oldestCachedOrder = newer;
    if (newer) newer.older = older;
    else this.newestCachedOrder = older;

    this.slugByOrderId.delete(orderId);
    this.ordersById.delete(orderId);
  }

  /** Recover a resting order (and its marketSlug) so an uncached cancel can supply the slug. */
  private async loadOrderForCancel(
    orderId: string,
    credentials: PolymarketUsVenueCredentials,
  ): Promise<OrderForCancel> {
    const order = await fetchPmusOrder(this.readTransport(), orderId, { credentials });
    this.cacheOrder(orderId, order.marketId, order);
    return { slug: order.marketId, order };
  }
}

export interface PolymarketUsDirectAdapterOptions {
  apiKeyId: string;
  apiSecretKey?: string;
  origin?: string;
  /** Borrowed for the lifetime of the adapter. */
  signer?: PolymarketUsNativeSigner;
  nowMs?: () => number;
  /** Lifetime of market hints for standalone parseOrder calls. Defaults to 30 seconds. */
  pendingSlugTtlMs?: number;
  tif?: PolymarketUsTimeInForce;
}

function directId(value: unknown): value is string {
  return validId(value) && value !== '.' && value !== '..' && !SURROGATE_RE.test(value);
}

function directOrigin(raw = DEFAULT_POLYMARKET_US_API_URL): string {
  const url = new URL(raw);
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  directCheck(url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
  directCheck(raw === url.origin || raw === url.origin + '/');
  return url.origin;
}

function directLimitBody(
  order: Readonly<DirectOrder>,
  spec: MarketExecutionSpec,
  salt: number,
  tif: PolymarketUsDirectAdapterOptions['tif'],
) {
  directCheck(
    directId(order.id) &&
      directId(order.marketId) &&
      directId(order.outcomeId) &&
      Number.isSafeInteger(salt) &&
      salt >= 0 &&
      spec.version === 1 &&
      spec.venue === 'polymarket_us' &&
      spec.marketId === order.marketId &&
      spec.outcomeId === order.outcomeId &&
      Number.isSafeInteger(order.size) &&
      order.size > 0 &&
      typeof spec.minOrderSize === 'string' &&
      MIN_ORDER_SIZE_RE.test(spec.minOrderSize) &&
      typeof spec.tickSize === 'string' &&
      TICK_SIZE_RE.test(spec.tickSize),
  );
  const minOrderSize = Number(spec.minOrderSize);
  directCheck(minOrderSize > 0 && order.size >= minOrderSize);
  const { slug, intent } = resolveIntent(order);
  const price = limitAmount(intent, order.price, Number(spec.tickSize));
  return limitBody(slug, intent, price, order.size, tif);
}

function fillPrice(amount: unknown, intent: PolymarketUsOrderIntent | undefined): number {
  directCheck(directRecord(amount) && (amount.currency === undefined || amount.currency === 'USD'));
  directCheck(intent !== undefined);
  const longPrice = directQuantity(amount.value);
  const userPrice = fromLongSidePrice(intent, longPrice);
  // Remove float drift from the complement so a short fill at 0.9 records 0.1.
  return isLongIntent(intent) ? Number(userPrice.toFixed(15)) : userPrice;
}

function parseDirectOrder(body: Record<string, unknown>): { result: OrderResult; slug?: string } {
  const { executions = [], order = body } = body;
  directCheck(directRecord(order) && Array.isArray(executions));
  // An envelope cannot override the state or quantities in an order snapshot.
  if (order !== body || executions.length) {
    directCheck(!executions.length || order === body);
    for (const key in body) {
      if (!Object.hasOwn(body, key)) continue;
      directCheck(key === 'id' || key === 'order' || key === 'marketSlug' || key === 'executions');
    }
  }
  let fills: Fill[] | undefined;
  let firstFillId: string | undefined;
  let fillIds: Set<string> | undefined;
  let id: string | undefined;
  let slug: string | undefined;
  let intent: PolymarketUsOrderIntent | undefined;
  let rejected = false;
  let filled = 0;

  function identify(snapshot: Record<string, unknown>) {
    directCheck(
      snapshot.fills === undefined &&
        snapshot.error === undefined &&
        snapshot.success === undefined &&
        snapshot.status === undefined,
    );
    if (snapshot.id !== undefined) {
      directCheck(directId(snapshot.id) && (id === undefined || id === snapshot.id));
      id = snapshot.id;
    }
    if (snapshot.marketSlug !== undefined) {
      directCheck(
        directId(snapshot.marketSlug) && (slug === undefined || slug === snapshot.marketSlug),
      );
      slug = snapshot.marketSlug;
    }
    if (snapshot.intent !== undefined) {
      directCheck(intent === undefined || intent === snapshot.intent);
      directCheck(
        snapshot.intent === 'ORDER_INTENT_BUY_LONG' ||
          snapshot.intent === 'ORDER_INTENT_SELL_LONG' ||
          snapshot.intent === 'ORDER_INTENT_BUY_SHORT' ||
          snapshot.intent === 'ORDER_INTENT_SELL_SHORT',
      );
      intent = snapshot.intent;
    }
  }

  identify(body);
  if (order !== body) identify(order);
  let snapshot = order;
  for (let i = 0; i < executions.length; i++) {
    const execution = executions[i];
    directCheck(directRecord(execution) && directRecord(execution.order));
    snapshot = execution.order;
    identify(snapshot);
    const { type } = execution;
    const size = execution.lastShares === undefined ? 0 : directQuantity(execution.lastShares);
    if (type === 'EXECUTION_TYPE_FILL' || type === 'EXECUTION_TYPE_PARTIAL_FILL') {
      directCheck(size > 0 && directId(execution.id));
      if (firstFillId === undefined) {
        firstFillId = execution.id;
      } else if (fillIds === undefined) {
        directCheck(execution.id !== firstFillId);
        fillIds = new Set([firstFillId, execution.id]);
      } else {
        directCheck(!fillIds.has(execution.id));
        fillIds.add(execution.id);
      }
      filled += size;
      fills ??= [];
      fills.push({ fillId: execution.id, size, price: fillPrice(execution.lastPx, intent) });
    } else {
      directCheck(
        size === 0 &&
          (type === 'EXECUTION_TYPE_NEW' ||
            type === 'EXECUTION_TYPE_CANCELED' ||
            type === 'EXECUTION_TYPE_REPLACE' ||
            type === 'EXECUTION_TYPE_EXPIRED' ||
            type === 'EXECUTION_TYPE_DONE_FOR_DAY' ||
            type === 'EXECUTION_TYPE_REJECTED'),
      );
      rejected = type === 'EXECUTION_TYPE_REJECTED';
      if (rejected) directCheck(execution.tradeId === undefined && execution.lastPx === undefined);
    }
    if (snapshot.cumQuantity !== undefined) {
      directCheck(directQuantity(snapshot.cumQuantity) === filled);
    }
    directCheck(
      (!rejected && snapshot.state !== 'ORDER_STATE_REJECTED') || executions.length === 1,
    );
  }

  const { state, cumQuantity, leavesQuantity, quantity } = snapshot;
  const size = cumQuantity === undefined ? filled : directQuantity(cumQuantity);
  const remaining = leavesQuantity === undefined ? undefined : directQuantity(leavesQuantity);
  const total = quantity === undefined ? undefined : directQuantity(quantity);
  directCheck(total === undefined || (total > 0 && size + (remaining ?? 0) <= total));
  if (rejected || state === 'ORDER_STATE_REJECTED') {
    // Only a definitive rejection with no evidence of trading can release a reservation.
    directCheck(
      (state === undefined || state === 'ORDER_STATE_REJECTED') &&
        size === 0 &&
        !remaining &&
        (!fills || fills.length === 0) &&
        (!executions.length || rejected),
    );
    directCheck(snapshot.avgPx === undefined && snapshot.lastShares === undefined);
    directCheck(snapshot === body || snapshot.executions === undefined);
    return { result: { accepted: false }, slug };
  }

  directCheck(directId(id));
  switch (state) {
    case undefined: // The asynchronous create receipt contains only the exchange ID.
      directCheck(executions.length > 0 || (size === 0 && remaining === undefined));
      break;
    case 'ORDER_STATE_NEW':
    case 'ORDER_STATE_PENDING_NEW':
    case 'ORDER_STATE_PENDING_RISK':
      directCheck(size === 0 && remaining !== 0);
      break;
    case 'ORDER_STATE_PARTIALLY_FILLED':
      directCheck(size > 0 && remaining !== 0);
      break;
    case 'ORDER_STATE_FILLED':
      directCheck(size > 0 && !remaining && (total === undefined || size === total));
      break;
    case 'ORDER_STATE_CANCELED':
    case 'ORDER_STATE_EXPIRED':
      directCheck(!remaining);
      break;
    case 'ORDER_STATE_PENDING_CANCEL':
    case 'ORDER_STATE_PENDING_REPLACE':
    case 'ORDER_STATE_REPLACED':
      break;
    default:
      throw Error('Invalid venue response');
  }

  const result: OrderResult = { accepted: true, venueOrderId: id };
  if (fills && fills.length > 0) {
    result.fills = fills;
  } else if (size > 0) {
    // A limit price alone is not evidence of the execution price.
    result.fills = [{ fillId: id, size, price: fillPrice(snapshot.avgPx, intent) }];
  }
  return { result, slug };
}

/** Signs Polymarket US limit orders locally for DirectSession. */
export class PolymarketUsDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'polymarket_us';
  readonly origin: string;
  readonly #now: () => number;
  readonly #tif: PolymarketUsDirectAdapterOptions['tif'];
  readonly #slugs = new Map<string, string>();
  readonly #pendingSlugTtlMs: number;
  readonly #pending: { id: string; slug: string; signedAtMs: number }[] = [];
  #unmatchedReceipts = 0;
  #droppedAtMs?: number;
  #keyId: string;
  #privateKey?: KeyObject;
  #native?: PolymarketUsNativeSigner;
  #owned = false;
  #closed = false;

  constructor(options: PolymarketUsDirectAdapterOptions) {
    try {
      const { apiKeyId, apiSecretKey, signer, tif, pendingSlugTtlMs = 30_000 } = options;
      directCheck(Number.isSafeInteger(pendingSlugTtlMs) && pendingSlugTtlMs > 0);
      this.#pendingSlugTtlMs = pendingSlugTtlMs;
      this.origin = directOrigin(options.origin);
      this.#now = options.nowMs ?? Date.now;
      directCheck(
        tif === undefined ||
          tif === 'TIME_IN_FORCE_GOOD_TILL_CANCEL' ||
          tif === 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL' ||
          tif === 'TIME_IN_FORCE_FILL_OR_KILL',
      );
      this.#tif = tif;
      directCheck(validId(apiKeyId) && API_KEY_ID_RE.test(apiKeyId));
      this.#keyId = apiKeyId;
      if (signer !== undefined) {
        directCheck(typeof signer.signRequest === 'function');
        this.#native = signer;
      } else {
        directCheck(typeof apiSecretKey === 'string' && apiSecretKey.length <= 88);
        const Native = directNativeAddon()?.PolymarketUsSigner;
        if (Native) {
          this.#native = new Native(apiKeyId, apiSecretKey);
          this.#owned = true;
        } else {
          this.#privateKey = ed25519PrivateKey(apiSecretKey, true);
        }
      }
    } catch {
      throw Error('Invalid Polymarket US credentials or options');
    }
  }

  #request(path: string, body: object, timestamp = this.#now()) {
    directCheck(Number.isSafeInteger(timestamp) && timestamp >= 0);
    const method = 'POST' as const;
    const queryIdx = path.indexOf('?');
    const pathname = queryIdx === -1 ? path : path.slice(0, queryIdx);
    const ts = String(timestamp);
    let signature: string;
    if (this.#native) {
      const result = this.#native.signRequest(timestamp, method, pathname);
      directCheck(result.accessKey === this.#keyId && result.timestamp === ts);
      signature = result.signature;
      directCheck(
        typeof signature === 'string' &&
          signature.length === 88 &&
          signature.endsWith('==') &&
          Buffer.from(signature, 'base64').toString('base64') === signature,
      );
    } else {
      const message = Buffer.from(`${ts}${method}${pathname}`);
      signature = edSign(null, message, this.#privateKey!).toString('base64');
    }
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
      'X-PM-Access-Key': this.#keyId,
      'X-PM-Timestamp': ts,
      'X-PM-Signature': signature,
    };
    return { method, path, headers, body: JSON.stringify(body) };
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Polymarket US adapter closed');
    try {
      const body = directLimitBody(order, spec, salt, this.#tif);
      const signedAtMs = this.#now();
      const request = this.#request('/v1/orders', body, signedAtMs);
      this.#prune(signedAtMs);
      if (this.#pending.length === MAX_PENDING_SLUGS) {
        // Eviction must not turn a mixed batch into an apparently unambiguous one.
        this.#droppedAtMs = this.#pending.shift()!.signedAtMs;
        this.#unmatchedReceipts = 0;
      }
      this.#pending.push({ id: order.id, slug: body.marketSlug, signedAtMs });
      return request;
    } catch {
      throw Error('Polymarket US order signing failed');
    }
  }

  #remember(id: string, slug: string) {
    this.#slugs.delete(id);
    this.#slugs.set(id, slug);
    if (this.#slugs.size > DEFAULT_MAX_CACHED_ORDERS) {
      this.#slugs.delete(this.#slugs.keys().next().value!);
    }
  }

  #prune(now: number) {
    const pending = this.#pending;
    let expired = 0;
    while (
      expired < pending.length &&
      now - pending[expired]!.signedAtMs > this.#pendingSlugTtlMs
    ) {
      expired++;
    }
    if (expired > 0) {
      pending.splice(0, expired);
      this.#unmatchedReceipts =
        expired >= this.#unmatchedReceipts ? 0 : this.#unmatchedReceipts - expired;
    }
    if (this.#droppedAtMs !== undefined && now - this.#droppedAtMs > this.#pendingSlugTtlMs) {
      this.#droppedAtMs = undefined;
    }
  }

  #consumeSlug(order?: Readonly<DirectOrder>, reported?: string) {
    let known = order?.marketId ?? reported;
    const pending = this.#pending;
    if (!pending.length) return known;
    this.#prune(this.#now());
    if (known !== undefined) {
      let match = -1;
      for (let i = 0; i < pending.length; i++) {
        const entry = pending[i]!;
        if (entry.slug === known && (!order || entry.id === order.id)) {
          match = i;
          break;
        }
      }
      if (match >= 0) pending.splice(match, 1);
    } else if (this.#droppedAtMs === undefined && pending.length) {
      const candidate = pending[0]!.slug;
      let allMatch = true;
      for (let i = 1; i < pending.length; i++) {
        if (pending[i]!.slug !== candidate) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        pending.shift();
        known = candidate;
      } else {
        // Count this receipt but retain every possible market until the group drains.
        this.#unmatchedReceipts++;
      }
    }
    if (this.#unmatchedReceipts === pending.length) {
      pending.length = 0;
      this.#unmatchedReceipts = 0;
    }
    return known;
  }

  parseOrder(response: VenueResponse, order?: Readonly<DirectOrder>): OrderResult {
    let parsed: ReturnType<typeof parseDirectOrder>;
    try {
      parsed = parseDirectOrder(directReceipt(response));
    } catch {
      this.#consumeSlug(order);
      throw Error('Invalid venue response');
    }
    // DirectSession knows the exact request even for out-of-order replies and after timeouts.
    const hint = this.#consumeSlug(order, parsed.slug);
    const slug = parsed.slug ?? hint;
    const { result } = parsed;
    if (!this.#closed && result.accepted && result.venueOrderId && directId(slug)) {
      this.#remember(result.venueOrderId, slug);
    }
    return result;
  }

  /** Supply marketSlug after eviction or for ambiguous ID-only replies within pendingSlugTtlMs. */
  signCancel(venueOrderId: string, marketSlug = this.#slugs.get(venueOrderId)) {
    if (this.#closed) throw Error('Polymarket US adapter closed');
    try {
      directCheck(directId(venueOrderId) && directId(marketSlug));
      const path = `/v1/order/${encodeURIComponent(venueOrderId)}/cancel`;
      const request = this.#request(path, { marketSlug });
      this.#remember(venueOrderId, marketSlug);
      return request;
    } catch {
      throw Error('Polymarket US cancel signing failed');
    }
  }

  parseCancel(response: VenueResponse) {
    try {
      const body = directReceipt(response);
      for (const key in body) {
        if (Object.hasOwn(body, key)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#slugs.clear();
    this.#pending.length = 0;
    this.#unmatchedReceipts = 0;
    this.#droppedAtMs = undefined;
    this.#keyId = '';
    this.#privateKey = undefined;
    const signer = this.#native;
    this.#native = undefined;
    try {
      if (this.#owned) signer?.close();
    } catch {
      throw Error('Polymarket US signer close failed');
    }
  }
}
