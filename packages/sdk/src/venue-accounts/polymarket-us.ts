import { createPrivateKey, sign as edSign, type KeyObject } from 'node:crypto';
import { NetworkError, NotSupportedError, PredictefyError, ValidationError } from '../errors.js';
import type {
  PolymarketUsCreateOrderParams,
  PolymarketUsOrder,
  PolymarketUsVenueCredentials,
} from './types.js';
import { fetchVenueJson, finiteNumber, resolveFetch } from './shared.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';

// Authenticated Polymarket US REST origin. Public gateway reads are out of scope.
const DEFAULT_POLYMARKET_US_API_URL = 'https://api.polymarket.us';
const DEFAULT_MAX_CACHED_ORDERS = 4_096;

// Long-side price convention constants, ported from verified Polymarket US behavior.
const POLYMARKET_US_MIN_PRICE = 0.01;
const POLYMARKET_US_MAX_PRICE = 0.99;
const POLYMARKET_US_TICK_SIZE = 0.001;
const POLYMARKET_US_PRICE_DECIMALS = 3;

// PKCS8 DER prefix for a raw 32-byte Ed25519 seed (OID 1.3.101.112 + OCTET STRING).
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// The four Polymarket US order intents = side (buy/sell) x book side (long/short).
type PolymarketUsOrderIntent =
  | 'ORDER_INTENT_BUY_LONG'
  | 'ORDER_INTENT_SELL_LONG'
  | 'ORDER_INTENT_BUY_SHORT'
  | 'ORDER_INTENT_SELL_SHORT';

// Prices are always quoted long-side (USD Amount), even for short orders.
interface WireAmount {
  value: string;
  currency: 'USD';
}

// Only the create/lookup response fields this path reads. Full SDK shapes are not needed.
interface CreateOrderResponse {
  id?: string;
}
interface WireOrder {
  marketSlug?: string;
  intent?: PolymarketUsOrderIntent;
  price?: { value?: string };
  quantity?: number;
  cumQuantity?: number;
  leavesQuantity?: number;
  state?: string;
}
interface GetOrderResponse {
  order?: WireOrder;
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

function unsupported(verb: string, reason: string): NotSupportedError {
  return new NotSupportedError({
    status: 501,
    code: 'NOT_SUPPORTED',
    message: `Polymarket US ${verb} is not supported: ${reason}`,
    retryable: false,
    exchange: 'PolymarketUS',
  });
}

function isLongIntent(intent: PolymarketUsOrderIntent): boolean {
  return intent === 'ORDER_INTENT_BUY_LONG' || intent === 'ORDER_INTENT_SELL_LONG';
}

/** Round to the tick size (default 0.001), re-rounding to kill float drift. Does not bound-check. */
function roundToTickSize(price: number, tickSize: number = POLYMARKET_US_TICK_SIZE): number {
  const ticks = Math.round(price / tickSize);
  const rounded = ticks * tickSize;
  const scale = 10 ** POLYMARKET_US_PRICE_DECIMALS;
  return Math.round(rounded * scale) / scale;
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

/** Convert a user-facing side price to the long-side price the API expects (short => 1 - price). */
function toLongSidePrice(intent: PolymarketUsOrderIntent, userPrice: number): number {
  validatePriceBounds(userPrice);
  if (isLongIntent(intent)) return userPrice;
  const longPrice = 1 - userPrice;
  validatePriceBounds(longPrice);
  return longPrice;
}

/** Inverse of toLongSidePrice: recover the user-facing side price from a long-side price. */
function fromLongSidePrice(intent: PolymarketUsOrderIntent, longPrice: number): number {
  validatePriceBounds(longPrice);
  if (isLongIntent(intent)) return longPrice;
  const userPrice = 1 - longPrice;
  validatePriceBounds(userPrice);
  return userPrice;
}

/** Build a validated USD Amount from a long-side price, formatted to the venue's 3-decimal tick. */
function toAmount(longPrice: number, tickSize: number = POLYMARKET_US_TICK_SIZE): WireAmount {
  const rounded = roundToTickSize(longPrice, tickSize);
  validatePriceBounds(rounded);
  return { value: rounded.toFixed(POLYMARKET_US_PRICE_DECIMALS), currency: 'USD' };
}

function priceFromAmount(amount: { value?: string } | undefined): number {
  if (!amount || !amount.value) return 0;
  return parseFloat(amount.value);
}

// Official ORDER_STATE_* -> normalized status. The public status set has no 'expired'; it maps to 'canceled'.
function mapOrderStatus(state: string | undefined): PolymarketUsOrder['status'] {
  switch (state) {
    case 'ORDER_STATE_FILLED':
      return 'filled';
    case 'ORDER_STATE_CANCELED':
    case 'ORDER_STATE_EXPIRED':
      return 'canceled';
    case 'ORDER_STATE_REJECTED':
      return 'rejected';
    case 'ORDER_STATE_PARTIALLY_FILLED':
    case 'ORDER_STATE_REPLACED':
      return 'open';
    default:
      return 'pending';
  }
}

function ed25519PrivateKeyFromSeed(seed: Buffer): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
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
  const ts = String(timestamp);
  const decoded = Buffer.from(secretKey, 'base64');
  const seed = decoded.length === 64 ? decoded.subarray(0, 32) : decoded;
  if (seed.length !== 32) {
    throw validation('Polymarket US secretKey must base64-decode to a 32- or 64-byte Ed25519 key');
  }
  const message = Buffer.from(`${ts}${method}${path}`, 'utf8');
  const signature = edSign(null, message, ed25519PrivateKeyFromSeed(seed)).toString('base64');
  return {
    'X-PM-Access-Key': keyId,
    'X-PM-Timestamp': ts,
    'X-PM-Signature': signature,
  };
}

/** Client-side Ed25519 signer and venue-direct REST trader for Polymarket US limit orders. */
export class PolymarketUsAccountClient {
  private readonly volume: VenueVolumeSink;
  private readonly credentials?: PolymarketUsVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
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
    this.credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.baseUrl = (opts.baseUrl ?? DEFAULT_POLYMARKET_US_API_URL).replace(/\/+$/, '');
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
    const credentials = this.requireCredentials();
    const { slug, intent } = this.resolveIntent(params);
    const quantity = this.checkedQuantity(params.amount);

    // Round to tick, bound-check, then convert to the long-side price the API quotes.
    const rounded = roundToTickSize(params.price, params.tickSize);
    validatePriceBounds(rounded);
    const priceAmount = toAmount(toLongSidePrice(intent, rounded), params.tickSize);

    const body = {
      marketSlug: slug,
      intent,
      type: 'ORDER_TYPE_LIMIT',
      price: priceAmount,
      quantity,
      tif: 'TIME_IN_FORCE_GOOD_TILL_CANCEL',
      // Truthful for SDK-placed orders: never manually clicked.
      manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
    };

    const res = await this.authedJson<CreateOrderResponse>('POST', '/v1/orders', credentials, body);
    const id = typeof res.id === 'string' ? res.id : '';
    if (!id) {
      throw new NetworkError({
        status: 0,
        code: 'INVALID_RESPONSE',
        message: 'Polymarket US order response did not contain an order id',
        retryable: false,
        exchange: 'PolymarketUS',
      });
    }

    const order: PolymarketUsOrder = {
      id,
      marketId: slug,
      outcomeId: params.outcomeId,
      side: params.side,
      type: 'limit',
      price: params.price,
      amount: quantity,
      status: 'open',
      filled: 0,
      remaining: quantity,
      timestamp: this.clock(),
    };
    this.cacheOrder(id, slug, order);
    // 2026-12-02: one placed observation after the venue accepts; never changes this result.
    this.volume.placed({
      instrumentId: slug,
      outcomeId: params.outcomeId,
      orderId: id,
      quantity: sdkVolumeAmount(quantity, 'contract'),
      limitPrice: sdkVolumeAmount(params.price, 'USD/contract', 'USD'),
      side: params.side,
      orderType: 'limit',
      timeInForce: 'GTC',
    });
    return order;
  }

  /** Cancel an open order. Supplies the SDK-required marketSlug from cache or a venue lookup. */
  async cancelOrder(orderId: string): Promise<PolymarketUsOrder> {
    if (!orderId) throw validation('Polymarket US orderId is required');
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

  async fetchOrder(_orderId: string): Promise<never> {
    throw unsupported('fetchOrder', 'this client exposes venue-direct trading writes only');
  }

  async fetchOpenOrders(_marketId?: string): Promise<never> {
    throw unsupported('fetchOpenOrders', 'this client exposes venue-direct trading writes only');
  }

  async fetchClosedOrders(): Promise<never> {
    throw unsupported('fetchClosedOrders', 'this client exposes venue-direct trading writes only');
  }

  async fetchAllOrders(): Promise<never> {
    throw unsupported('fetchAllOrders', 'this client exposes venue-direct trading writes only');
  }

  async fetchMyTrades(): Promise<never> {
    throw unsupported('fetchMyTrades', 'this client exposes venue-direct trading writes only');
  }

  async fetchPositions(): Promise<never> {
    throw unsupported('fetchPositions', 'this client exposes venue-direct trading writes only');
  }

  async fetchBalance(): Promise<never> {
    throw unsupported('fetchBalance', 'this client exposes venue-direct trading writes only');
  }

  /** Sign the request path and POST/GET JSON directly to the authenticated Polymarket US origin. */
  private async authedJson<T>(
    method: string,
    path: string,
    credentials: PolymarketUsVenueCredentials,
    body?: unknown,
  ): Promise<T> {
    // Sign the exact pathname we fetch, matching the official client (query excluded).
    const url = new URL(path, this.baseUrl);
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
      ...buildPolymarketUsAuthHeaders(
        credentials.keyId,
        credentials.secretKey,
        method,
        url.pathname,
        this.clock(),
      ),
    };
    return fetchVenueJson<T>(this.fetchImpl, url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      // Never forward Polymarket US signed auth headers across an origin redirect.
      redirect: 'error',
    });
  }

  private requireCredentials(): PolymarketUsVenueCredentials {
    if (!this.credentials?.keyId || !this.credentials?.secretKey) {
      throw new PredictefyError({
        status: 0,
        code: 'VENUE_CREDENTIALS_REQUIRED',
        message: 'Polymarket US keyId and secretKey are required for client-side trading',
        retryable: false,
        exchange: 'PolymarketUS',
      });
    }
    return this.credentials;
  }

  /** Map side + `${slug}:long|:short` outcome onto the venue's market slug and order intent. */
  private resolveIntent(params: PolymarketUsCreateOrderParams): {
    slug: string;
    intent: PolymarketUsOrderIntent;
  } {
    const slug = params.marketId;
    if (!slug) throw validation('Polymarket US marketId (market slug) is required');
    let isShort: boolean;
    if (params.outcomeId === `${slug}:long`) isShort = false;
    else if (params.outcomeId === `${slug}:short`) isShort = true;
    else
      throw validation('Polymarket US outcomeId must be "<marketId>:long" or "<marketId>:short"');

    let intent: PolymarketUsOrderIntent;
    if (params.side === 'buy' && !isShort) intent = 'ORDER_INTENT_BUY_LONG';
    else if (params.side === 'sell' && !isShort) intent = 'ORDER_INTENT_SELL_LONG';
    else if (params.side === 'buy' && isShort) intent = 'ORDER_INTENT_BUY_SHORT';
    else intent = 'ORDER_INTENT_SELL_SHORT';
    return { slug, intent };
  }

  private checkedQuantity(amount: number): number {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw validation('Polymarket US order amount must be a positive number of contracts');
    }
    return amount;
  }

  private getCachedOrder(orderId: string): OrderForCancel | undefined {
    const entry = this.slugByOrderId.get(orderId);
    const order = this.ordersById.get(orderId);
    if (!entry || !order) return undefined;

    this.cacheOrder(orderId, entry.slug, order);
    return { slug: entry.slug, order };
  }

  private cacheOrder(orderId: string, slug: string, order: PolymarketUsOrder): void {
    const cached = this.slugByOrderId.get(orderId);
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
    const res = await this.authedJson<GetOrderResponse>(
      'GET',
      `/v1/order/${encodeURIComponent(orderId)}`,
      credentials,
    );
    const raw = res.order;
    const intent = raw?.intent;
    if (
      !raw ||
      typeof raw.marketSlug !== 'string' ||
      !raw.marketSlug ||
      (intent !== 'ORDER_INTENT_BUY_LONG' &&
        intent !== 'ORDER_INTENT_SELL_LONG' &&
        intent !== 'ORDER_INTENT_BUY_SHORT' &&
        intent !== 'ORDER_INTENT_SELL_SHORT')
    ) {
      throw validation('Polymarket US order lookup did not return the original order');
    }
    const slug = raw.marketSlug;
    const short = intent === 'ORDER_INTENT_BUY_SHORT' || intent === 'ORDER_INTENT_SELL_SHORT';
    const side =
      intent === 'ORDER_INTENT_BUY_LONG' || intent === 'ORDER_INTENT_BUY_SHORT' ? 'buy' : 'sell';
    const amount = finiteNumber(raw.quantity) ?? 0;
    const order: PolymarketUsOrder = {
      id: orderId,
      marketId: slug,
      outcomeId: short ? `${slug}:short` : `${slug}:long`,
      side,
      type: 'limit',
      price: fromLongSidePrice(intent, priceFromAmount(raw.price)),
      amount,
      status: mapOrderStatus(raw.state),
      filled: finiteNumber(raw.cumQuantity) ?? 0,
      remaining: finiteNumber(raw.leavesQuantity) ?? amount,
      timestamp: this.clock(),
    };
    this.cacheOrder(orderId, slug, order);
    return { slug, order };
  }
}
