import { createHmac } from 'node:crypto';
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
  receipt as directReceipt,
  record as directRecord,
} from '../direct-transport/adapters/shared.js';
import {
  DirectExecutionOutcomeUnknownError,
  NotSupportedError,
  PredictefyError,
} from '../errors.js';
import { fetchVenueJson, orderWrite, resolveFetch } from './shared.js';
import { plainDecimal as geminiPlainDecimal, subtractDecimal } from './lossless-decimal.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';
import type { GeminiNonceMode, GeminiTitanVenueCredentials } from './types.js';

const GEMINI_BASE_URL = 'https://api.gemini.com';
const ORDER_PATH = '/v1/prediction-markets/order';
const CANCEL_ORDER_PATH = '/v1/prediction-markets/order/cancel';
// Batch place and batch cancel of 1-20 entries, each signed once as one payload.
// https://developer.gemini.com/specs/openapi/prediction-markets.yaml (placeOrderBatch, cancelOrderBatch)
const BATCH_ORDER_PATH = '/v1/prediction-markets/order/batch';
const BATCH_CANCEL_PATH = '/v1/prediction-markets/order/batch/cancel';
const BATCH_MAX = 20;
const ACTIVE_ORDERS_PATH = '/v1/prediction-markets/orders/active';
const ORDER_HISTORY_PATH = '/v1/prediction-markets/orders/history';
const POSITIONS_PATH = '/v1/prediction-markets/positions';
const SETTLED_POSITIONS_PATH = '/v1/prediction-markets/positions/settled';
const TERMS_PATH = '/v1/prediction-markets/terms';
const TERMS_STATUS_PATH = '/v1/prediction-markets/terms/status';
const TERMS_ACCEPT_PATH = '/v1/prediction-markets/terms/accept';

type GeminiPrivatePath =
  | typeof ORDER_PATH
  | typeof CANCEL_ORDER_PATH
  | typeof BATCH_ORDER_PATH
  | typeof BATCH_CANCEL_PATH
  | typeof ACTIVE_ORDERS_PATH
  | typeof ORDER_HISTORY_PATH
  | typeof POSITIONS_PATH
  | typeof SETTLED_POSITIONS_PATH
  | typeof TERMS_STATUS_PATH
  | typeof TERMS_ACCEPT_PATH;

export interface GeminiTitanCreateOrderParams {
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit' | 'stop-limit';
  amount: number;
  price?: number;
  /** Trigger price in (0, 1). Required for `stop-limit`, refused on every other type. */
  stopPrice?: number;
  denom?: 'usdc' | 'shares';
  slippage_pct?: number;
  fee?: number;
  tickSize?: number;
  negRisk?: boolean;
  onBehalfOf?: number;
}

export interface GeminiTitanOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit' | 'stop-limit';
  price?: number;
  stopPrice?: number;
  amount: number;
  status: 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';
  filled: number;
  filledShares?: number;
  remaining: number;
  timestamp: number;
  fee?: number;
  feeRateBps?: number;
  txHash?: string | null;
  chain?: string | null;
  blockNumber?: number | null;
}

interface GeminiRawOrder {
  orderId: number;
  status: string;
  symbol: string;
  side: 'buy' | 'sell';
  outcome: 'yes' | 'no';
  orderType?: string;
  quantity: string;
  filledQuantity: string;
  price: string;
  stopPrice?: string;
  createdAt: string;
}

/** One batch-place entry, in request order: the accepted order or Gemini's rejection. */
export type GeminiTitanBatchOrderResult =
  | { ok: true; order: GeminiTitanOrder }
  | { ok: false; error: string; message: string };

export interface GeminiTitanBatchCreateResponse {
  results: GeminiTitanBatchOrderResult[];
}

/** One batch-cancel entry, in request order. `Unconfirmed` marks an id Gemini did not answer. */
export type GeminiTitanBatchCancelResult =
  | { orderId: string; ok: true }
  | { orderId: string; ok: false; error: string; message: string };

export interface GeminiTitanBatchCancelResponse {
  results: GeminiTitanBatchCancelResult[];
}

export interface GeminiOrderReadParams {
  limit?: number;
  offset?: number;
}

export interface GeminiOrderHistoryReadParams extends GeminiOrderReadParams {
  status?: 'filled' | 'cancelled';
  symbol?: string;
}

export interface GeminiPositionReadParams {
  eventTicker?: string;
  limit?: number;
  offset?: number;
  sort?:
    | 'positionValue'
    | '+positionValue'
    | '-positionValue'
    | 'unrealizedPnl'
    | '+unrealizedPnl'
    | '-unrealizedPnl'
    | 'expiryDate'
    | '+expiryDate'
    | '-expiryDate';
}

export interface GeminiSettledPositionReadParams {
  eventTicker?: string;
  limit?: number;
  offset?: number;
  sort?: 'date' | '-date' | 'payout' | '+payout' | '-payout';
  search?: string;
  category?: string;
  withCashOuts?: boolean;
}

export interface GeminiOrdersResponse {
  orders: GeminiRawOrder[];
  pagination: { limit: number; offset: number; count: number };
}

export interface GeminiPositionsResponse {
  positions: Record<string, unknown>[];
  total: number | null;
}

export interface GeminiSettledPositionsResponse extends GeminiPositionsResponse {
  totalPayout?: string;
  totalCostBasis?: string;
  totalNetProfit?: string;
}

export interface GeminiTitanTerms {
  termsType: string;
  version: number;
  content: string;
  updatedAt: string;
}

export interface GeminiTitanTermsStatus {
  hasAcceptedLatest: boolean;
  acceptedVersion?: number | null;
  latestVersion?: number | null;
}

export interface GeminiTitanAcceptTermsResponse {
  success: boolean;
}

export interface GeminiRequestHeadersArgs {
  credentials: GeminiTitanVenueCredentials;
  payload: Record<string, unknown>;
}

/** Sign Gemini's base64 JSON payload locally with the user's API secret. */
export function buildGeminiRequestHeaders(args: GeminiRequestHeadersArgs): Record<string, string> {
  const encodedPayload = Buffer.from(JSON.stringify(args.payload)).toString('base64');
  const signature = createHmac('sha384', args.credentials.apiSecret)
    .update(encodedPayload)
    .digest('hex');
  return {
    'Content-Type': 'text/plain',
    'Content-Length': '0',
    'X-GEMINI-APIKEY': args.credentials.apiKey,
    'X-GEMINI-PAYLOAD': encodedPayload,
    'X-GEMINI-SIGNATURE': signature,
    'Cache-Control': 'no-cache',
  };
}

/**
 * Accept BOTH outcome-id forms so an id read from this SDK's own catalog works here.
 * The CANONICAL 4-part `GEMI:{eventTicker}:{instrumentSymbol}:{side}` is what every other
 * surface emits (`packages/venues` `toOutcomeId`, adapter `map-gemini`, account
 * `normalize-gemini`); the 3-part `GEMI:{instrumentSymbol}:{outcome}` is the legacy form
 * this client used to require alone, and stays accepted unchanged. Both feed the SAME
 * `{symbol, outcome}` downstream — Gemini's order payload keys on the instrument symbol
 * plus the outcome, and carries no event ticker, so part 1 of the 4-part id is parsed past.
 * Side tokens stay strict lowercase `yes`/`no`, matching `decodeOutcomeId`.
 */
function parseOutcomeId(outcomeId: string): { symbol: string; outcome: 'yes' | 'no' } {
  const parts = outcomeId.split(':');
  // 4-part: [GEMI, eventTicker, instrumentSymbol, side]. 3-part: [GEMI, instrumentSymbol, outcome].
  const symbol = parts.length === 4 ? parts[2] : parts[1];
  const outcome = parts.length === 4 ? parts[3] : parts[2];
  if (
    (parts.length !== 3 && parts.length !== 4) ||
    parts[0] !== 'GEMI' ||
    !symbol ||
    (outcome !== 'yes' && outcome !== 'no')
  ) {
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_OUTCOME_ID_INVALID',
      message: `invalid Gemini Titan outcome ID: ${outcomeId}`,
      retryable: false,
      exchange: 'gemini',
    });
  }
  return { symbol, outcome };
}

function parseMarketId(marketId: string): string {
  if (marketId.startsWith('gemi-') && marketId.length > 'gemi-'.length) {
    return marketId.slice('gemi-'.length);
  }
  throw new PredictefyError({
    status: 0,
    code: 'VENUE_MARKET_ID_INVALID',
    message: `invalid Gemini Titan market ID: ${marketId}`,
    retryable: false,
    exchange: 'gemini',
  });
}

function normalizeStatus(status: string): GeminiTitanOrder['status'] {
  switch (status.toLowerCase()) {
    case 'filled':
      return 'filled';
    case 'cancelled':
    case 'canceled':
      return 'canceled';
    case 'rejected':
      return 'rejected';
    case 'pending':
      return 'pending';
    default:
      return 'open';
  }
}

function normalizeOrder(raw: GeminiRawOrder): GeminiTitanOrder {
  const amount = Number.parseFloat(raw.quantity);
  const filled = Number.parseFloat(raw.filledQuantity);
  return {
    id: String(raw.orderId),
    marketId: `gemi-${raw.symbol}`,
    // Legacy 3-part id on purpose: Gemini's raw order rows carry no event ticker, so the
    // canonical 4-part form cannot be rebuilt here without inventing identity. Round-tripping
    // this id back into createOrder still works — parseOutcomeId accepts both forms.
    outcomeId: `GEMI:${raw.symbol}:${raw.outcome}`,
    side: raw.side,
    type: raw.orderType === 'stop-limit' ? 'stop-limit' : 'limit',
    price: Number.parseFloat(raw.price),
    ...(raw.stopPrice !== undefined ? { stopPrice: Number.parseFloat(raw.stopPrice) } : {}),
    amount,
    status: normalizeStatus(raw.status),
    filled,
    remaining: subtractDecimal(amount, filled),
    timestamp: new Date(raw.createdAt).getTime(),
  };
}

/** A placement answered 2xx without a usable receipt: the order may be live. */
function placementUnknown(): DirectExecutionOutcomeUnknownError {
  return new DirectExecutionOutcomeUnknownError({
    status: 0,
    code: 'DIRECT_EXECUTION_OUTCOME_UNKNOWN',
    message:
      'Gemini Titan returned no valid order receipt. The order may have reached the venue: ' +
      'check open orders and history before sending it again.',
    retryable: false,
    exchange: 'gemini',
    // Gemini has neither a hosted execution record nor a client order id to reconcile by.
    executionId: '',
    clientOrderId: '',
  });
}

function invalidOrder(message: string): PredictefyError {
  return new PredictefyError({
    status: 0,
    code: 'VENUE_ORDER_INVALID',
    message: `invalid Gemini Titan order: ${message}`,
    retryable: false,
    exchange: 'gemini',
  });
}

export { geminiPlainDecimal };

/** Prices and stop prices are finite numbers strictly inside (0, 1); anything else fails closed. */
function priceDecimal(value: unknown, label: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
    throw invalidOrder(`${label} must be a finite number in (0, 1)`);
  }
  return geminiPlainDecimal(value);
}

function quantityDecimal(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw invalidOrder('amount must be a finite number > 0');
  }
  return geminiPlainDecimal(value);
}

/** Validate one order fully before any HTTP call and return its exact Gemini OrderRequest body. */
function orderBody(params: GeminiTitanCreateOrderParams | undefined): Record<string, unknown> {
  if (typeof params !== 'object' || params === null) throw invalidOrder('order must be an object');
  const { symbol, outcome } = parseOutcomeId(params.outcomeId);
  const { type, side } = params;
  if (type !== 'market' && type !== 'limit' && type !== 'stop-limit') {
    throw invalidOrder('type must be market, limit, or stop-limit');
  }
  if (side !== 'buy' && side !== 'sell') throw invalidOrder('side must be buy or sell');
  const quantity = quantityDecimal(params.amount);
  if (type !== 'stop-limit' && params.stopPrice !== undefined) {
    throw invalidOrder("stopPrice is only accepted with type 'stop-limit'");
  }
  if (type === 'stop-limit' && params.price === undefined) {
    throw invalidOrder('price is required for a stop-limit order');
  }
  // An unpriced market or limit order keeps its pre-existing 0.50 default.
  const price = params.price === undefined ? '0.50' : priceDecimal(params.price, 'price');
  let stopPrice: string | undefined;
  if (type === 'stop-limit') {
    stopPrice = priceDecimal(params.stopPrice, 'stopPrice');
    // Spec (placeOrder, Stop-Limit Orders): buy needs stopPrice <= price, sell stopPrice >= price.
    const [stop, limit] = [Number(stopPrice), Number(price)];
    if (side === 'buy' ? stop > limit : stop < limit) {
      throw invalidOrder(
        `${side} stop-limit requires stopPrice ${side === 'buy' ? '<=' : '>='} price`,
      );
    }
  }
  return {
    symbol,
    orderType: type === 'stop-limit' ? 'stop-limit' : 'limit',
    side,
    quantity,
    price,
    ...(stopPrice !== undefined ? { stopPrice } : {}),
    outcome,
    timeInForce: type === 'market' ? 'immediate-or-cancel' : 'good-til-cancel',
  };
}

/** Copy a 1-20 entry batch (holes become undefined so per-item checks see them). */
function batchItems<T>(items: readonly T[], label: string): (T | undefined)[] {
  if (!Array.isArray(items) || items.length < 1 || items.length > BATCH_MAX) {
    throw invalidOrder(`${label} must hold 1 to ${BATCH_MAX} entries`);
  }
  return Array.from(items);
}

/** Order ids are canonical positive decimal strings within the safe-integer range. */
function batchOrderId(value: unknown): number {
  const id = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id)) throw invalidOrder('order ids must be positive integer strings');
  return id;
}

/** A receipt price is a full plain-decimal string strictly inside (0, 1); junk, padding, or exponents fail. */
function isReceiptPrice(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^\d+(?:\.\d+)?$/.test(value) &&
    Number(value) > 0 &&
    Number(value) < 1
  );
}

/** A receipt quantity is a plain-decimal string that stays finite once parsed. */
function isReceiptQuantity(value: unknown): boolean {
  return (
    typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value))
  );
}

/**
 * Narrow an untrusted placement receipt (single or batch entry) to the raw-order fields `normalizeOrder` reads. The receipt
 * must match its submitted body on symbol, outcome, side, and order type, so an order id is
 * never attributed to another request. An omitted orderType keeps the submitted one.
 */
function parseRawOrder(value: unknown, sent: Record<string, unknown>): GeminiRawOrder {
  const row = asRecord(value, 'batch order');
  const { side, outcome } = row;
  if (
    !Number.isSafeInteger(row.orderId) ||
    Number(row.orderId) <= 0 ||
    row.symbol !== sent.symbol ||
    (side !== 'buy' && side !== 'sell') ||
    side !== sent.side ||
    (outcome !== 'yes' && outcome !== 'no') ||
    outcome !== sent.outcome ||
    typeof row.status !== 'string' ||
    !isReceiptQuantity(row.quantity) ||
    Number(row.quantity) <= 0 ||
    !isReceiptQuantity(row.filledQuantity) ||
    typeof row.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(row.createdAt)) ||
    (row.orderType !== undefined && row.orderType !== sent.orderType) ||
    !isReceiptPrice(row.price) ||
    (sent.orderType === 'stop-limit'
      ? row.stopPrice != null && !isReceiptPrice(row.stopPrice)
      : row.stopPrice != null)
  ) {
    throw malformedTerms('batch order');
  }
  return {
    orderId: Number(row.orderId),
    status: String(row.status),
    symbol: String(row.symbol),
    side,
    outcome,
    orderType: String(sent.orderType),
    quantity: String(row.quantity),
    filledQuantity: String(row.filledQuantity),
    price: String(row.price),
    ...(row.stopPrice != null ? { stopPrice: String(row.stopPrice) } : {}),
    createdAt: String(row.createdAt),
  };
}

/** A rejected entry must carry Gemini's error class; the message is optional detail. */
function batchError(
  row: Record<string, unknown>,
  what: string,
): { error: string; message: string } {
  if (typeof row.error !== 'string' || row.error.length === 0) throw malformedTerms(what);
  return { error: row.error, message: typeof row.message === 'string' ? row.message : '' };
}

function malformedTerms(what: string): PredictefyError {
  return new PredictefyError({
    status: 0,
    code: 'VENUE_RESPONSE_INVALID',
    message: `malformed Gemini Titan ${what} response`,
    retryable: false,
    exchange: 'gemini',
  });
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw malformedTerms(what);
  }
  return Object.fromEntries(Object.entries(value));
}

/** Optional nullable version: absent, null, or a non-negative safe integer; anything else fails closed. */
function optionalVersion(value: unknown, what: string): number | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw malformedTerms(what);
}

function parseTerms(body: unknown): GeminiTitanTerms {
  const row = asRecord(body, 'terms');
  const { termsType, version, content, updatedAt } = row;
  if (
    typeof termsType !== 'string' ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    typeof content !== 'string' ||
    content.trim().length === 0 ||
    typeof updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(updatedAt))
  ) {
    throw malformedTerms('terms');
  }
  return { termsType, version, content, updatedAt };
}

function parseTermsStatus(body: unknown): GeminiTitanTermsStatus {
  const row = asRecord(body, 'terms status');
  if (typeof row.hasAcceptedLatest !== 'boolean') throw malformedTerms('terms status');
  const status: GeminiTitanTermsStatus = { hasAcceptedLatest: row.hasAcceptedLatest };
  const accepted = optionalVersion(row.acceptedVersion, 'terms status');
  const latest = optionalVersion(row.latestVersion, 'terms status');
  if (accepted !== undefined) status.acceptedVersion = accepted;
  if (latest !== undefined) status.latestVersion = latest;
  // A true flag must not contradict the versions, or callers would skip accepting newer terms.
  if (status.hasAcceptedLatest && latest != null && (accepted == null || accepted < latest)) {
    throw malformedTerms('terms status');
  }
  return status;
}

function parseAcceptTerms(body: unknown): GeminiTitanAcceptTermsResponse {
  const row = asRecord(body, 'terms accept');
  if (typeof row.success !== 'boolean') throw malformedTerms('terms accept');
  return { success: row.success };
}

function unsupported(verb: string, reason: string): NotSupportedError {
  return new NotSupportedError({
    status: 0,
    code: 'NOT_SUPPORTED',
    message: `Gemini Titan ${verb} is not supported: ${reason}`,
    retryable: false,
    exchange: 'gemini',
  });
}

function isGeminiNonceMode(value: unknown): value is GeminiNonceMode {
  return value === 'incremental' || value === 'timestamp';
}

/**
 * Gemini Titan owner client. Credentials sign empty-body requests in this process and
 * are sent only to Gemini's venue-direct API.
 */
export class GeminiTitanAccountClient {
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: GeminiTitanVenueCredentials;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  private lastNonce = 0;

  constructor(
    opts: {
      credentials?: GeminiTitanVenueCredentials;
      fetchImpl?: typeof fetch;
      clock?: () => number;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
    } = {},
  ) {
    this.volume = new VenueVolumeSink('gemini-titan', opts);
    this.#credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.clock = opts.clock ?? Date.now;
  }

  /** Whether this SDK instance has credentials for venue-direct owner operations. */
  isConfigured(): boolean {
    return Boolean(this.#credentials?.apiKey && this.#credentials.apiSecret);
  }

  /** Build, sign, and submit a normalized order directly to Gemini Titan. */
  async createOrder(params: GeminiTitanCreateOrderParams): Promise<GeminiTitanOrder> {
    const body = orderBody(params);
    const write = this.post<unknown>(ORDER_PATH, body);
    const raw = await orderWrite(write, 'check open orders and history');
    let receipt: GeminiRawOrder;
    try {
      receipt = parseRawOrder(raw, body);
    } catch {
      throw placementUnknown();
    }
    const order = normalizeOrder(receipt);
    this.reportPlaced(params, order);
    return order;
  }

  /**
   * Place 1-20 orders in one signed request. Every order is validated before the call. Gemini
   * submits them sequentially and non-atomically, so each result is accepted or rejected alone.
   */
  async batchCreateOrders(
    orders: readonly GeminiTitanCreateOrderParams[],
  ): Promise<GeminiTitanBatchCreateResponse> {
    const items = batchItems(orders, 'orders');
    const bodies = items.map(orderBody);
    const write = this.post<unknown>(BATCH_ORDER_PATH, { orders: bodies });
    const raw = asRecord(await orderWrite(write, 'check open orders and history'), 'batch');
    // Results come back in request order, one per entry; any other count is untrustworthy.
    if (!Array.isArray(raw.results) || raw.results.length !== bodies.length) {
      throw malformedTerms('batch order');
    }
    const seenIds = new Set<number>();
    const results = Array.from(
      raw.results,
      (entry: unknown, index): GeminiTitanBatchOrderResult => {
        const row = asRecord(entry, 'batch order');
        if (row.order !== undefined && row.error === undefined) {
          const placed = parseRawOrder(row.order, bodies[index]!);
          // Two accepted entries with one venue id leave a caller one id to cancel two orders.
          if (seenIds.has(placed.orderId)) throw malformedTerms('batch order');
          seenIds.add(placed.orderId);
          return { ok: true, order: normalizeOrder(placed) };
        }
        if (row.order !== undefined) throw malformedTerms('batch order');
        return { ok: false, ...batchError(row, 'batch order') };
      },
    );
    // Report only after the whole response parsed, so a malformed body reports nothing.
    results.forEach((result, index) => {
      if (result.ok) this.reportPlaced(items[index]!, result.order);
    });
    return { results };
  }

  /**
   * Cancel 1-20 orders in one signed request. Results are matched by order id and returned in
   * request order; an id Gemini did not answer stays as an `Unconfirmed` failure, never success.
   */
  async batchCancelOrders(orderIds: readonly string[]): Promise<GeminiTitanBatchCancelResponse> {
    const ids = batchItems(orderIds, 'orderIds').map(batchOrderId);
    if (new Set(ids).size !== ids.length) throw invalidOrder('order ids must be unique');
    const raw = asRecord(await this.post<unknown>(BATCH_CANCEL_PATH, { orderIds: ids }), 'batch');
    if (!Array.isArray(raw.results)) throw malformedTerms('batch cancel');
    const byId = new Map<number, GeminiTitanBatchCancelResult>();
    for (const entry of raw.results) {
      const row = asRecord(entry, 'batch cancel');
      const id = row.orderId;
      // Unknown or duplicated ids mean the receipt cannot be attributed safely.
      if (typeof id !== 'number' || !ids.includes(id) || byId.has(id)) {
        throw malformedTerms('batch cancel');
      }
      byId.set(
        id,
        row.result === 'ok' && row.error === undefined
          ? { orderId: String(id), ok: true }
          : { orderId: String(id), ok: false, ...batchError(row, 'batch cancel') },
      );
    }
    const results = ids.map(
      (id): GeminiTitanBatchCancelResult =>
        byId.get(id) ?? {
          orderId: String(id),
          ok: false,
          error: 'Unconfirmed',
          message: 'Gemini returned no result for this order',
        },
    );
    for (const result of results) {
      if (result.ok) {
        this.volume.state({
          orderId: result.orderId,
          orderState: 'cancelled',
          instrumentId: null,
          outcomeId: null,
        });
      }
    }
    return { results };
  }

  /** Cancel a Gemini Titan order through its authenticated raw-order endpoint. */
  async cancelOrder(orderId: string): Promise<GeminiTitanOrder> {
    const order = normalizeOrder(
      await this.post<GeminiRawOrder>(CANCEL_ORDER_PATH, {
        orderId: Number.parseInt(orderId, 10),
      }),
    );
    // 2026-12-02: report the observed state after the venue answers the cancel.
    this.volume.state({
      orderId: String(order.id),
      orderState: order.status === 'canceled' ? 'cancelled' : 'unknown',
      instrumentId: order.marketId,
      outcomeId: order.outcomeId,
    });
    return order;
  }

  async buildOrder(_params: GeminiTitanCreateOrderParams): Promise<never> {
    throw unsupported('buildOrder', 'orders are signed and submitted atomically by createOrder');
  }

  async submitOrder(_built: unknown): Promise<never> {
    throw unsupported('submitOrder', 'detached signed artifacts are intentionally not exposed');
  }

  async fetchOrder(_orderId: string): Promise<never> {
    throw unsupported('fetchOrder', 'the Titan reference exposes no single-order lookup');
  }

  /** Fetch one page of active orders; Gemini accepts its instrument symbol as a filter. */
  fetchOpenOrders(
    marketId?: string,
    params: GeminiOrderReadParams = {},
  ): Promise<GeminiOrdersResponse> {
    const symbol = marketId ? parseMarketId(marketId) : undefined;
    return this.post<GeminiOrdersResponse>(ACTIVE_ORDERS_PATH, {
      ...params,
      ...(symbol ? { symbol } : {}),
    });
  }

  /** Fetch filled and cancelled orders from Gemini's historical-order endpoint. */
  fetchClosedOrders(params: GeminiOrderHistoryReadParams = {}): Promise<GeminiOrdersResponse> {
    return this.post<GeminiOrdersResponse>(ORDER_HISTORY_PATH, { ...params });
  }

  /** Combine active and historical pages because Gemini keeps them on separate endpoints. */
  async fetchAllOrders(params: GeminiOrderReadParams = {}): Promise<GeminiTitanOrder[]> {
    const [active, history] = await Promise.all([
      this.fetchOpenOrders(undefined, params),
      this.fetchClosedOrders(params),
    ]);
    return [...active.orders, ...history.orders]
      .map(normalizeOrder)
      .sort((left, right) => right.timestamp - left.timestamp);
  }

  /**
   * Gemini has no dedicated Prediction Markets trades read. Keep only history rows
   * with an aggregate filled quantity; normalization does not invent fill-level facts.
   */
  async fetchMyTrades(params: GeminiOrderReadParams = {}): Promise<GeminiOrdersResponse> {
    const history = await this.fetchClosedOrders(params);
    return {
      ...history,
      orders: history.orders.filter((order) => Number(order.filledQuantity) > 0),
    };
  }

  /** Fetch current filled positions. Settled positions remain a distinct resource. */
  fetchPositions(params: GeminiPositionReadParams = {}): Promise<GeminiPositionsResponse> {
    return this.post<GeminiPositionsResponse>(POSITIONS_PATH, { ...params });
  }

  /** Fetch historically settled positions without mixing them into current-position pages. */
  fetchSettledPositions(
    params: GeminiSettledPositionReadParams = {},
  ): Promise<GeminiSettledPositionsResponse> {
    return this.post<GeminiSettledPositionsResponse>(SETTLED_POSITIONS_PATH, { ...params });
  }

  /** Fetch the current Prediction Markets terms. Public endpoint: no credentials are sent. */
  async fetchTerms(): Promise<GeminiTitanTerms> {
    return parseTerms(
      await fetchVenueJson<unknown>(this.fetchImpl, `${GEMINI_BASE_URL}${TERMS_PATH}`, {
        method: 'GET',
        redirect: 'error',
      }),
    );
  }

  /** Fetch whether the signed-in account accepted the latest terms. */
  async fetchTermsStatus(): Promise<GeminiTitanTermsStatus> {
    const credentials = this.requireCredentials();
    const payload = {
      request: TERMS_STATUS_PATH,
      nonce: this.nextNonce(),
      ...(credentials.account ? { account: credentials.account } : {}),
    };
    return parseTermsStatus(
      await fetchVenueJson<unknown>(this.fetchImpl, `${GEMINI_BASE_URL}${TERMS_STATUS_PATH}`, {
        method: 'GET',
        headers: buildGeminiRequestHeaders({ credentials, payload }),
        // Never forward Gemini API key and signature headers across an origin redirect.
        redirect: 'error',
      }),
    );
  }

  /** Accept the latest Prediction Markets terms for the signed-in account. */
  async acceptTerms(): Promise<GeminiTitanAcceptTermsResponse> {
    return parseAcceptTerms(await this.post<unknown>(TERMS_ACCEPT_PATH, {}));
  }

  async fetchBalance(): Promise<never> {
    throw unsupported(
      'fetchBalance',
      'the official specification pins no Prediction Markets balance or cash endpoint',
    );
  }

  // 2026-12-02: one placed observation after the venue accepts; never changes the result.
  private reportPlaced(params: GeminiTitanCreateOrderParams, order: GeminiTitanOrder): void {
    const market = params.type === 'market';
    this.volume.placed({
      instrumentId: order.marketId,
      outcomeId: params.outcomeId,
      orderId: String(order.id),
      quantity: sdkVolumeAmount(order.amount, 'share'),
      limitPrice: market ? null : sdkVolumeAmount(order.price, 'USD/share', 'USD'),
      side: params.side,
      // A triggered stop-limit rests as a limit order at `price`.
      orderType: market ? 'market' : 'limit',
      timeInForce: market ? 'IOC' : 'GTC',
    });
  }

  private async post<T>(path: GeminiPrivatePath, fields: Record<string, unknown>): Promise<T> {
    const credentials = this.requireCredentials();
    const payload = {
      request: path,
      nonce: this.nextNonce(),
      ...(credentials.account ? { account: credentials.account } : {}),
      ...fields,
    };
    return fetchVenueJson<T>(this.fetchImpl, `${GEMINI_BASE_URL}${path}`, {
      method: 'POST',
      headers: buildGeminiRequestHeaders({ credentials, payload }),
      body: '',
      // Never forward Gemini API key and signature headers across an origin redirect.
      redirect: 'error',
    });
  }

  private nextNonce(): number {
    const now = Math.trunc(this.clock());
    if (this.#credentials?.nonceMode === 'timestamp') return Math.floor(now / 1000);
    this.lastNonce = Math.max(now, this.lastNonce + 1);
    return this.lastNonce;
  }

  private requireCredentials(): GeminiTitanVenueCredentials {
    const configured = this.#credentials?.apiKey && this.#credentials.apiSecret;
    const { nonceMode = 'incremental' } = this.#credentials ?? {};
    if (configured && isGeminiNonceMode(nonceMode)) return this.#credentials!;
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: configured
        ? "Gemini nonceMode must be 'incremental' or 'timestamp'"
        : 'Gemini Titan apiKey and apiSecret are required for client-side owner operations',
      retryable: false,
      exchange: 'gemini',
    });
  }
}

// --- Wave 3 Direct zero-hop adapter ---

const MAX_GEMINI_PAYLOAD_BYTES = 64 * 1024;
const HEX_SHA384_RE = /^[0-9a-f]{96}$/;
const DIRECT_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const GEMINI_API_KEY_RE = /^[!-~]{1,256}$/;
const CANCEL_NON_TERMINAL_OR_REJECTED_STATUSES = new Set([
  'pending',
  'new',
  'open',
  'active',
  'accepted',
  'partially_filled',
  'partially-filled',
  'filled',
  'rejected',
]);

export type GeminiDirectTimeInForce = 'good-til-cancel' | 'immediate-or-cancel' | 'fill-or-kill';

export interface GeminiNativeAuthHeaders {
  apiKey: string;
  payload: string;
  signature: string;
}

export interface GeminiNativeSigner {
  readonly closed?: boolean;
  signPayloadJson(payloadJson: string): GeminiNativeAuthHeaders;
  verifySignature?(encodedPayload: string, signatureHex: string): boolean;
  close(): void;
}

interface GeminiNativeAddonSurface {
  ABI_VERSION: number;
  RECORD_LEN: number;
  GeminiSigner?: new (apiKey: string, apiSecret: string) => GeminiNativeSigner;
  signGeminiPayload?: (
    apiKey: string,
    apiSecret: string,
    payloadJson: string,
  ) => GeminiNativeAuthHeaders;
}

export interface GeminiDirectAdapterOptions {
  apiKey: string;
  apiSecret?: string;
  /** Optional Gemini master-key account name included in every signed private payload. */
  account?: string;
  origin?: string;
  /**
   * Native signer injection:
   * - instance: borrowed for the lifetime of the adapter (not closed on adapter.close()).
   * - false: force pure-Node HMAC-SHA384 fallback even when the native addon is installed.
   * - undefined: auto-detect native `GeminiSigner` / `signGeminiPayload`, falling back to
   *   pure-Node HMAC-SHA384 when absent.
   */
  signer?: GeminiNativeSigner | false;
  nowMs?: () => number;
  tif?: GeminiDirectTimeInForce;
  makerOrCancel?: boolean;
  /** Must match the nonce setting of the API key. Defaults to `incremental`. */
  nonceMode?: GeminiNonceMode;
}

function directGeminiId(value: unknown): value is string {
  return validId(value) && value !== '.' && value !== '..' && !/\p{Cs}/u.test(value);
}

function directGeminiOrigin(raw = GEMINI_BASE_URL): string {
  directCheck(typeof raw === 'string');
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  directCheck(url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
  directCheck(raw === url.origin || raw === url.origin + '/');
  return url.origin;
}

function parseNonNegDecimal(raw: unknown): { units: bigint; scale: number } {
  directCheck(typeof raw === 'string' && raw.length <= 64 && DIRECT_DECIMAL_RE.test(raw));
  const dot = raw.indexOf('.');
  const scale = dot < 0 ? 0 : raw.length - dot - 1;
  const units = BigInt(dot < 0 ? raw : raw.slice(0, dot) + raw.slice(dot + 1));
  return { units, scale };
}

function compareNonNegDecimal(a: string, b: string): number {
  const x = parseNonNegDecimal(a);
  const y = parseNonNegDecimal(b);
  const scale = Math.max(x.scale, y.scale);
  const xu = x.units * 10n ** BigInt(scale - x.scale);
  const yu = y.units * 10n ** BigInt(scale - y.scale);
  return xu < yu ? -1 : xu > yu ? 1 : 0;
}

function addNonNegDecimal(a: string, b: string): string {
  const x = parseNonNegDecimal(a);
  const y = parseNonNegDecimal(b);
  const scale = Math.max(x.scale, y.scale);
  const sum = x.units * 10n ** BigInt(scale - x.scale) + y.units * 10n ** BigInt(scale - y.scale);
  if (scale === 0) return sum.toString();
  const digits = sum.toString().padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function isDecimalMultiple(value: string, step: string): boolean {
  const v = parseNonNegDecimal(value);
  const s = parseNonNegDecimal(step);
  directCheck(s.units > 0n);
  const scale = Math.max(v.scale, s.scale);
  return (
    (v.units * 10n ** BigInt(scale - v.scale)) % (s.units * 10n ** BigInt(scale - s.scale)) === 0n
  );
}

function directGeminiOrderFields(
  order: Readonly<DirectOrder>,
  spec: MarketExecutionSpec,
  salt: number,
  tif: GeminiDirectTimeInForce,
  makerOrCancel: boolean,
): Record<string, unknown> {
  directCheck(
    directRecord(order) &&
      directRecord(spec) &&
      directGeminiId(order.id) &&
      directGeminiId(order.marketId) &&
      directGeminiId(order.outcomeId) &&
      (order.side === 'buy' || order.side === 'sell') &&
      Number.isSafeInteger(salt) &&
      salt >= 0 &&
      spec.version === 1 &&
      spec.venue === 'gemini' &&
      spec.marketId === order.marketId &&
      spec.outcomeId === order.outcomeId &&
      typeof order.price === 'number' &&
      Number.isFinite(order.price) &&
      order.price > 0 &&
      order.price < 1 &&
      typeof order.size === 'number' &&
      Number.isFinite(order.size) &&
      order.size > 0,
  );
  const marketSymbol = parseMarketId(order.marketId);
  const { symbol, outcome } = parseOutcomeId(order.outcomeId);
  directCheck(symbol === marketSymbol);

  const tick = parseNonNegDecimal(spec.tickSize);
  directCheck(tick.units > 0n && compareNonNegDecimal(spec.tickSize, '1') < 0);
  const minSize = parseNonNegDecimal(spec.minOrderSize);
  directCheck(minSize.units > 0n);

  const priceStr = geminiPlainDecimal(order.price);
  const quantityStr = geminiPlainDecimal(order.size);
  directCheck(
    isReceiptPrice(priceStr) &&
      isDecimalMultiple(priceStr, spec.tickSize) &&
      compareNonNegDecimal(quantityStr, spec.minOrderSize) >= 0,
  );

  return {
    symbol,
    orderType: 'limit',
    side: order.side,
    quantity: quantityStr,
    price: priceStr,
    outcome,
    timeInForce: tif,
    ...(makerOrCancel ? { makerOrCancel: true } : {}),
  };
}

function parseDirectGeminiOrderId(value: unknown): string {
  if (typeof value === 'number') {
    directCheck(Number.isSafeInteger(value) && value > 0);
    return String(value);
  }
  if (typeof value === 'string') {
    return String(batchOrderId(value));
  }
  throw Error('Invalid venue response');
}

function parseDirectGeminiOrderReceipt(
  body: Record<string, unknown>,
  order?: Readonly<DirectOrder>,
): OrderResult {
  directCheck(body.error === undefined);
  const expectedSymbol = order ? parseMarketId(order.marketId) : undefined;
  const expectedOutcome = order ? parseOutcomeId(order.outcomeId) : undefined;
  let expectedQtyStr: string | undefined;
  let expectedPriceStr: string | undefined;
  if (order) {
    directCheck(
      expectedSymbol === expectedOutcome?.symbol &&
        (order.side === 'buy' || order.side === 'sell') &&
        typeof order.price === 'number' &&
        Number.isFinite(order.price) &&
        order.price > 0 &&
        order.price < 1 &&
        typeof order.size === 'number' &&
        Number.isFinite(order.size) &&
        order.size > 0,
    );
    expectedPriceStr = geminiPlainDecimal(order.price);
    expectedQtyStr = geminiPlainDecimal(order.size);
    directCheck(
      isReceiptPrice(expectedPriceStr) &&
        expectedPriceStr.length <= 64 &&
        isReceiptQuantity(expectedQtyStr) &&
        expectedQtyStr.length <= 64,
    );
  }

  const status = typeof body.status === 'string' ? body.status.toLowerCase() : '';
  if (status === 'rejected') {
    // Only a definitive rejection with no live orderId and zero fill evidence releases spend.
    directCheck(body.orderId == null || body.orderId === '');
    if (body.symbol !== undefined) {
      directCheck(directGeminiId(body.symbol));
      if (expectedSymbol !== undefined) directCheck(body.symbol === expectedSymbol);
    }
    if (body.side !== undefined) {
      directCheck(body.side === 'buy' || body.side === 'sell');
      if (order !== undefined) directCheck(body.side === order.side);
    }
    if (body.outcome !== undefined) {
      directCheck(body.outcome === 'yes' || body.outcome === 'no');
      if (expectedOutcome !== undefined) directCheck(body.outcome === expectedOutcome.outcome);
    }
    if (body.quantity !== undefined) {
      directCheck(
        isReceiptQuantity(body.quantity) &&
          (body.quantity as string).length <= 64 &&
          compareNonNegDecimal(body.quantity as string, '0') > 0,
      );
      if (expectedQtyStr !== undefined) {
        directCheck(compareNonNegDecimal(body.quantity as string, expectedQtyStr) === 0);
      }
    }
    if (body.price !== undefined) {
      directCheck(isReceiptPrice(body.price) && (body.price as string).length <= 64);
      if (expectedPriceStr !== undefined) {
        directCheck(compareNonNegDecimal(body.price as string, expectedPriceStr) === 0);
      }
    }
    if (body.filledQuantity !== undefined) {
      directCheck(
        isReceiptQuantity(body.filledQuantity) &&
          compareNonNegDecimal(body.filledQuantity as string, '0') === 0,
      );
    }
    if (body.remainingQuantity !== undefined) {
      directCheck(
        isReceiptQuantity(body.remainingQuantity) &&
          compareNonNegDecimal(body.remainingQuantity as string, '0') === 0,
      );
    }
    directCheck(body.avgExecutionPrice == null);
    return { accepted: false };
  }

  const venueOrderId = parseDirectGeminiOrderId(body.orderId);
  directCheck(
    directGeminiId(body.symbol) &&
      (expectedSymbol === undefined || body.symbol === expectedSymbol) &&
      (body.side === 'buy' || body.side === 'sell') &&
      (order === undefined || body.side === order.side) &&
      (body.outcome === 'yes' || body.outcome === 'no') &&
      (expectedOutcome === undefined || body.outcome === expectedOutcome.outcome) &&
      (body.orderType === undefined || body.orderType === 'limit') &&
      isReceiptQuantity(body.quantity) &&
      (body.quantity as string).length <= 64 &&
      compareNonNegDecimal(body.quantity as string, '0') > 0 &&
      (expectedQtyStr === undefined ||
        compareNonNegDecimal(body.quantity as string, expectedQtyStr) === 0) &&
      isReceiptQuantity(body.filledQuantity) &&
      (body.filledQuantity as string).length <= 64 &&
      isReceiptPrice(body.price) &&
      (body.price as string).length <= 64 &&
      (expectedPriceStr === undefined ||
        compareNonNegDecimal(body.price as string, expectedPriceStr) === 0) &&
      typeof body.createdAt === 'string' &&
      Number.isFinite(Date.parse(body.createdAt)),
  );

  const qtyStr = body.quantity as string;
  const filledStr = body.filledQuantity as string;
  const hasFill = compareNonNegDecimal(filledStr, '0') > 0;
  const filledNum = Number(filledStr);
  directCheck(
    Number.isFinite(filledNum) &&
      filledNum <= Number.MAX_SAFE_INTEGER &&
      compareNonNegDecimal(filledStr, qtyStr) <= 0,
  );
  if (hasFill) directCheck(filledNum > 0);

  let remainingStr: string | undefined;
  if (body.remainingQuantity !== undefined) {
    directCheck(
      isReceiptQuantity(body.remainingQuantity) && (body.remainingQuantity as string).length <= 64,
    );
    remainingStr = body.remainingQuantity as string;
    directCheck(compareNonNegDecimal(addNonNegDecimal(filledStr, remainingStr), qtyStr) <= 0);
  }

  let accepted: boolean;
  switch (status) {
    case 'pending':
    case 'new':
    case 'open':
    case 'active':
    case 'accepted':
      accepted = true;
      break;
    case 'partially_filled':
    case 'partially-filled':
      directCheck(hasFill && compareNonNegDecimal(filledStr, expectedQtyStr ?? qtyStr) < 0);
      accepted = true;
      break;
    case 'filled':
      directCheck(
        hasFill &&
          compareNonNegDecimal(filledStr, qtyStr) === 0 &&
          (remainingStr === undefined || compareNonNegDecimal(remainingStr, '0') === 0),
      );
      accepted = true;
      break;
    case 'cancelled':
    case 'canceled':
    case 'expired':
      directCheck(remainingStr === undefined || compareNonNegDecimal(remainingStr, '0') === 0);
      if (!hasFill && body.avgExecutionPrice != null) {
        directCheck(compareNonNegDecimal(body.avgExecutionPrice as string, '0') === 0);
      }
      accepted = hasFill;
      break;
    default:
      throw Error('Invalid venue response');
  }

  const result: OrderResult = { accepted, venueOrderId };
  if (hasFill) {
    // Limit price alone is not evidence of an execution price; require venue avgExecutionPrice.
    directCheck(
      isReceiptPrice(body.avgExecutionPrice) && (body.avgExecutionPrice as string).length <= 64,
    );
    const avgPriceStr = body.avgExecutionPrice as string;
    const limitPriceStr = expectedPriceStr ?? (body.price as string);
    const cmpLimit = compareNonNegDecimal(avgPriceStr, limitPriceStr);
    const side = order?.side ?? body.side;
    directCheck(side === 'buy' ? cmpLimit <= 0 : cmpLimit >= 0);
    const avgPrice = Number(avgPriceStr);
    directCheck(Number.isFinite(avgPrice) && avgPrice > 0 && avgPrice < 1);
    result.fills = [{ fillId: venueOrderId, size: filledNum, price: avgPrice }];
  }
  return result;
}

/**
 * Zero-hop Gemini Titan adapter for DirectSession. Uses native `GeminiSigner` (or
 * `signGeminiPayload`) from `@predictefy/exec-core-node` when available, with pure-Node
 * HMAC-SHA384 fallback when absent. Holds zero `#pending` state across transport errors.
 */
export class GeminiDirectAdapter implements VenueDirectAdapter {
  readonly venue = 'gemini';
  readonly origin: string;
  readonly #now: () => number;
  readonly #tif: GeminiDirectTimeInForce;
  readonly #makerOrCancel: boolean;
  readonly #nonceMode: GeminiNonceMode;
  #apiKey: string;
  #secret?: Buffer;
  #account?: string;
  #native?: GeminiNativeSigner;
  #nativeSignFn?: GeminiNativeAddonSurface['signGeminiPayload'];
  #owned = false;
  #lastNonce = 0;
  #closed = false;

  constructor(options: GeminiDirectAdapterOptions) {
    try {
      directCheck(directRecord(options));
      const {
        apiKey,
        apiSecret,
        account,
        signer,
        tif = 'good-til-cancel',
        makerOrCancel = false,
        nonceMode = 'incremental',
      } = options;
      this.origin = directGeminiOrigin(options.origin);
      this.#now = options.nowMs ?? Date.now;
      directCheck(typeof this.#now === 'function');
      directCheck(
        tif === 'good-til-cancel' || tif === 'immediate-or-cancel' || tif === 'fill-or-kill',
      );
      this.#tif = tif;
      directCheck(typeof makerOrCancel === 'boolean');
      this.#makerOrCancel = makerOrCancel;
      directCheck(isGeminiNonceMode(nonceMode));
      this.#nonceMode = nonceMode;
      directCheck(typeof apiKey === 'string' && GEMINI_API_KEY_RE.test(apiKey));
      this.#apiKey = apiKey;
      if (account !== undefined) {
        directCheck(
          typeof account === 'string' &&
            account.length > 0 &&
            account.length <= 256 &&
            account.trim() === account &&
            !/[\p{Cc}\p{Cf}]/u.test(account),
        );
        this.#account = account;
      }

      if (signer !== undefined && signer !== false) {
        directCheck(directRecord(signer) && typeof signer.signPayloadJson === 'function');
        this.#native = signer;
      } else {
        directCheck(
          typeof apiSecret === 'string' &&
            apiSecret.length > 0 &&
            apiSecret.length <= 1024 &&
            !/[\r\n\0]/.test(apiSecret),
        );
        if (signer === false) {
          this.#secret = Buffer.from(apiSecret, 'utf8');
        } else {
          const addon = directNativeAddon() as GeminiNativeAddonSurface | undefined;
          if (typeof addon?.GeminiSigner === 'function') {
            this.#native = new addon.GeminiSigner(apiKey, apiSecret);
            this.#owned = true;
          } else if (typeof addon?.signGeminiPayload === 'function') {
            this.#nativeSignFn = addon.signGeminiPayload;
            this.#secret = Buffer.from(apiSecret, 'utf8');
          } else {
            this.#secret = Buffer.from(apiSecret, 'utf8');
          }
        }
      }
    } catch {
      this.close();
      throw Error('Invalid Gemini credentials or options');
    }
  }

  #nextNonce(): number {
    const now = this.#now();
    directCheck(Number.isSafeInteger(now) && now >= 0);
    if (this.#nonceMode === 'timestamp') {
      // Gemini checks this against its own clock, so two requests in one second may share it.
      directCheck(now >= 1000);
      return Math.floor(now / 1000);
    }
    const next = Math.max(now, this.#lastNonce + 1);
    directCheck(Number.isSafeInteger(next) && next > this.#lastNonce);
    this.#lastNonce = next;
    return next;
  }

  #signPayload(payloadJson: string): { encodedPayload: string; signature: string } {
    directCheck(payloadJson.length > 0);
    directCheck(Buffer.byteLength(payloadJson, 'utf8') <= MAX_GEMINI_PAYLOAD_BYTES);
    const encodedPayload = Buffer.from(payloadJson, 'utf8').toString('base64');

    if (this.#native) {
      const out = this.#native.signPayloadJson(payloadJson);
      directCheck(
        directRecord(out) &&
          out.apiKey === this.#apiKey &&
          out.payload === encodedPayload &&
          typeof out.signature === 'string' &&
          HEX_SHA384_RE.test(out.signature),
      );
      return { encodedPayload, signature: out.signature };
    }
    if (this.#nativeSignFn) {
      const out = this.#nativeSignFn(this.#apiKey, this.#secret!.toString('utf8'), payloadJson);
      directCheck(
        directRecord(out) &&
          out.apiKey === this.#apiKey &&
          out.payload === encodedPayload &&
          typeof out.signature === 'string' &&
          HEX_SHA384_RE.test(out.signature),
      );
      return { encodedPayload, signature: out.signature };
    }
    const signature = createHmac('sha384', this.#secret!).update(encodedPayload).digest('hex');
    return { encodedPayload, signature };
  }

  #request(path: GeminiPrivatePath, fields: Record<string, unknown>) {
    const payload = {
      request: path,
      nonce: this.#nextNonce(),
      ...(this.#account !== undefined ? { account: this.#account } : {}),
      ...fields,
    };
    const payloadJson = JSON.stringify(payload);
    const { encodedPayload, signature } = this.#signPayload(payloadJson);
    // WarmVenuePool forbids Content-Length headers; body is empty for Gemini header-signed POSTs.
    return {
      method: 'POST' as const,
      path,
      headers: {
        'Content-Type': 'text/plain',
        'X-GEMINI-APIKEY': this.#apiKey,
        'X-GEMINI-PAYLOAD': encodedPayload,
        'X-GEMINI-SIGNATURE': signature,
        'Cache-Control': 'no-cache',
      },
      body: '',
    };
  }

  signOrder(order: Readonly<DirectOrder>, spec: MarketExecutionSpec, salt: number) {
    if (this.#closed) throw Error('Gemini adapter closed');
    try {
      const fields = directGeminiOrderFields(order, spec, salt, this.#tif, this.#makerOrCancel);
      return this.#request(ORDER_PATH, fields);
    } catch {
      throw Error('Gemini order signing failed');
    }
  }

  /**
   * Parse a Gemini placement receipt. Relies solely on the per-request `order` pass-through
   * (zero `#pending` state). Never swallows malformed JSON or non-2xx HTTP status.
   */
  parseOrder(response: VenueResponse, order?: Readonly<DirectOrder>): OrderResult {
    const body = directReceipt(response);
    try {
      return parseDirectGeminiOrderReceipt(body, order);
    } catch {
      throw Error('Invalid venue response');
    }
  }

  signCancel(venueOrderId: string) {
    if (this.#closed) throw Error('Gemini adapter closed');
    try {
      const orderId = batchOrderId(venueOrderId);
      return this.#request(CANCEL_ORDER_PATH, { orderId });
    } catch {
      throw Error('Gemini cancel signing failed');
    }
  }

  /**
   * Parse a Gemini cancel receipt. Never swallows malformed JSON, non-2xx error status, or
   * unrecognized payloads: those throw `Error('Invalid venue response')`.
   */
  parseCancel(response: VenueResponse, venueOrderId?: string): boolean {
    const body = directReceipt(response);
    try {
      const expectedOrderId =
        venueOrderId === undefined ? undefined : String(batchOrderId(venueOrderId));
      if (body.orderId !== undefined) {
        const receiptOrderId = parseDirectGeminiOrderId(body.orderId);
        if (expectedOrderId !== undefined) directCheck(receiptOrderId === expectedOrderId);
      }
      if (body.result !== undefined) directCheck(typeof body.result === 'string');
      if (body.status !== undefined) directCheck(typeof body.status === 'string');

      const hasResult = body.result !== undefined;
      const result = hasResult ? (body.result as string).toLowerCase() : '';
      const hasStatus = body.status !== undefined;
      const status = hasStatus ? (body.status as string).toLowerCase() : '';
      const hasError = body.error !== undefined;
      const isCanceledStatus = status === 'canceled' || status === 'cancelled';

      if (hasError) {
        directCheck(
          typeof body.error === 'string' &&
            body.error.length > 0 &&
            result !== 'ok' &&
            !isCanceledStatus,
        );
        if (hasResult) directCheck(result === 'error' || result === 'failed');
        if (hasStatus) directCheck(CANCEL_NON_TERMINAL_OR_REJECTED_STATUSES.has(status));
        return false;
      }

      const checkConfirmedCancelFields = () => {
        directCheck(
          body.success !== false &&
            body.ok !== false &&
            body.canceled !== false &&
            body.cancelled !== false,
        );
        if (body.remainingQuantity !== undefined) {
          directCheck(
            isReceiptQuantity(body.remainingQuantity) &&
              (body.remainingQuantity as string).length <= 64 &&
              compareNonNegDecimal(body.remainingQuantity as string, '0') === 0,
          );
        }
        if (body.filledQuantity !== undefined) {
          directCheck(
            isReceiptQuantity(body.filledQuantity) && (body.filledQuantity as string).length <= 64,
          );
          if (
            compareNonNegDecimal(body.filledQuantity as string, '0') === 0 &&
            body.avgExecutionPrice != null
          ) {
            directCheck(compareNonNegDecimal(body.avgExecutionPrice as string, '0') === 0);
          }
        }
      };

      if (hasResult) {
        if (result === 'ok') {
          if (hasStatus) directCheck(isCanceledStatus);
          checkConfirmedCancelFields();
          return true;
        }
        if (result === 'error' || result === 'failed') {
          if (hasStatus) directCheck(!isCanceledStatus);
          return false;
        }
        throw Error('Invalid venue response');
      }
      if (hasStatus) {
        if (isCanceledStatus) {
          directCheck(body.orderId !== undefined);
          checkConfirmedCancelFields();
          return true;
        }
        if (CANCEL_NON_TERMINAL_OR_REJECTED_STATUSES.has(status)) {
          return false;
        }
      }
      throw Error('Invalid venue response');
    } catch {
      throw Error('Invalid venue response');
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#apiKey = '';
    this.#account = undefined;
    this.#nativeSignFn = undefined;
    this.#secret?.fill(0);
    this.#secret = undefined;
    const signer = this.#native;
    this.#native = undefined;
    const owned = this.#owned;
    this.#owned = false;
    try {
      if (owned) signer?.close();
    } catch {
      throw Error('Gemini signer close failed');
    }
  }
}
