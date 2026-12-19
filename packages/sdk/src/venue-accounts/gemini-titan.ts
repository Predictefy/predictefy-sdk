import { createHmac } from 'node:crypto';
import {
  DirectExecutionOutcomeUnknownError,
  NotSupportedError,
  PredictefyError,
} from '../errors.js';
import { fetchVenueJson, orderWrite, resolveFetch } from './shared.js';
import { plainDecimal as geminiPlainDecimal } from './lossless-decimal.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';
import type { GeminiTitanVenueCredentials } from './types.js';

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
    remaining: amount - filled,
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

/**
 * Gemini Titan owner client. Credentials sign empty-body requests in this process and
 * are sent only to Gemini's venue-direct API.
 */
export class GeminiTitanAccountClient {
  private readonly volume: VenueVolumeSink;
  private readonly credentials?: GeminiTitanVenueCredentials;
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
    this.credentials = opts.credentials;
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.clock = opts.clock ?? Date.now;
  }

  /** Whether this SDK instance has credentials for venue-direct owner operations. */
  isConfigured(): boolean {
    return Boolean(this.credentials?.apiKey && this.credentials.apiSecret);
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
    this.lastNonce = Math.max(now, this.lastNonce + 1);
    return this.lastNonce;
  }

  private requireCredentials(): GeminiTitanVenueCredentials {
    if (this.credentials?.apiKey && this.credentials.apiSecret) return this.credentials;
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: 'Gemini Titan apiKey and apiSecret are required for client-side owner operations',
      retryable: false,
      exchange: 'gemini',
    });
  }
}
