import {
  mapApiError,
  NetworkError,
  NotFoundError,
  NotSupportedError,
  PredictefyError,
  UnauthorizedError,
  ValidationError,
} from '../errors.js';
import { INTENT_DECIMAL_SCALE, parseIntentDecimal } from './lossless-decimal.js';
import { orderWrite, resolveFetch } from './shared.js';
import { VenueVolumeSink, type VenueVolumeOptions } from './volume-sink.js';
import { sdkVolumeAmount } from '../volume-observations.js';
import type {
  SmarketsCreateOrderParams,
  SmarketsOrder,
  SmarketsVenueCredentials,
} from './types.js';

const SMARKETS_BASE_URL = 'https://api.smarkets.com';
const SESSION_TTL_MS = 30 * 60 * 1000;
const SESSION_EXPIRY_MARGIN_MS = 60 * 1000;
const UNIT_SCALE = 10_000;
const QUANTITY_RISK_SCALE = 100_000_000;
const MINIMUM_RISK = 0.05;
const MARKET_BUY_PRICE = 9_999;
const MARKET_SELL_PRICE = 1;
// These aggressive endpoints also maximize each side's risk factor. A better buy fill lowers
// price; a better sell fill raises it. Either way, fixed-quantity caller risk can only fall.

interface SmarketsSessionResponse {
  factor?: string;
  token?: string | null;
  stop?: string | null;
}

interface SmarketsCreateOrderResponse {
  order_id: string;
  market_id: string;
  contract_id: string;
  side: string;
  price: number;
  quantity?: number;
  total_executed_quantity?: number;
  available_quantity?: number;
}

interface SmarketsRawOrder {
  id: string;
  market_id: string;
  contract_id: string;
  side: string;
  state: string;
  type: string;
  price: number;
  quantity: number;
  quantity_filled: number;
  quantity_unfilled: number;
  created_datetime: string;
}

interface SmarketsOrdersResponse {
  orders?: SmarketsRawOrder[];
}

export interface SmarketsReadParams {
  limit?: number;
  /** Opaque `pagination.next_page` query returned by the venue. */
  cursor?: string;
}

function toVenueUnits(value: number): number {
  return Math.round(value * UNIT_SCALE);
}

function fromVenueUnits(value: number): number {
  return value / UNIT_SCALE;
}

function validation(message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'VALIDATION_ERROR',
    message,
    retryable: false,
    exchange: 'smarkets',
  });
}

function orderPrice(params: SmarketsCreateOrderParams): number {
  if (params.side !== 'buy' && params.side !== 'sell') {
    throw validation('Smarkets order side must be buy or sell');
  }
  if (params.type !== 'market' && params.type !== 'limit') {
    throw validation('Smarkets order type must be market or limit');
  }
  if (params.type === 'market') {
    return params.side === 'buy' ? MARKET_BUY_PRICE : MARKET_SELL_PRICE;
  }
  if (params.price === undefined) throw validation('Smarkets limit orders require a price');
  const price = Number.isFinite(params.price) ? toVenueUnits(params.price) : Number.NaN;
  if (
    !Number.isInteger(price) ||
    price < 1 ||
    price >= UNIT_SCALE ||
    fromVenueUnits(price) !== params.price
  ) {
    throw validation('Smarkets limit order price must be between 0.0001 and 0.9999');
  }
  return price;
}

function sideRiskFactor(side: SmarketsCreateOrderParams['side'], price: number): number {
  return side === 'buy' ? price : UNIT_SCALE - price;
}

function riskToQuantity(
  amount: number,
  price: number,
  side: SmarketsCreateOrderParams['side'],
): number {
  if (!Number.isFinite(amount) || amount < MINIMUM_RISK) {
    throw validation('Smarkets order risk amount must be at least 0.05 currency units');
  }
  const riskFactor = sideRiskFactor(side, price);
  // Buy uses d=price and sell uses d=10,000-price. Because q=floor(amount*1e8/d),
  // q <= amount*1e8/d; multiplying by positive d/1e8 proves both realized risks <= amount.
  const units = parseIntentDecimal(amount)?.units;
  if (!units) throw validation('Smarkets risk amount cannot be represented exactly');
  const quantity = Number(
    (units * BigInt(QUANTITY_RISK_SCALE)) / (INTENT_DECIMAL_SCALE * BigInt(riskFactor)),
  );
  if (!Number.isSafeInteger(quantity))
    throw validation('Smarkets order quantity exceeds safe integer range');
  return quantity;
}

function quantityToRisk(
  quantity: number,
  price: number,
  side: SmarketsCreateOrderParams['side'],
): number {
  return (quantity * sideRiskFactor(side, price)) / QUANTITY_RISK_SCALE;
}

function orderStatus(state: string): SmarketsOrder['status'] {
  if (state === 'created') return 'pending';
  if (state === 'filled' || state === 'settled') return 'filled';
  return 'open';
}

function orderType(type: string): SmarketsOrder['type'] {
  return type === 'immediate_or_cancel' ? 'market' : 'limit';
}

/**
 * Venue-direct Smarkets trading with a user-supplied full account login.
 *
 * SECURITY: the email and password control the caller's Smarkets account. Protect
 * them as account credentials and prefer a dedicated, restricted account. They are
 * sent only to Smarkets from this process. The session token is held only in volatile
 * memory and is never logged, returned, persisted, or sent to Predictefy.
 */
export class SmarketsAccountClient {
  private readonly fetchImpl: typeof fetch;
  private readonly volume: VenueVolumeSink;
  readonly #credentials?: SmarketsVenueCredentials;
  private readonly clock: () => number;
  #sessionToken: string | null = null;
  private sessionExpiry = 0;
  private loginPromise: Promise<void> | null = null;

  constructor(
    opts: {
      credentials?: SmarketsVenueCredentials;
      fetchImpl?: typeof fetch;
      clock?: () => number;
      volumeReporter?: VenueVolumeOptions['volumeReporter'];
      volumeAccountAlias?: VenueVolumeOptions['volumeAccountAlias'];
    } = {},
  ) {
    this.fetchImpl = resolveFetch(opts.fetchImpl);
    this.volume = new VenueVolumeSink('smarkets', opts);
    this.#credentials = opts.credentials;
    this.clock = opts.clock ?? Date.now;
  }

  /** Whether this SDK instance can establish a local owner session. */
  isConfigured(): boolean {
    return Boolean(this.#credentials?.email && this.#credentials.password);
  }

  /** Retrieve the evidenced account balance object without changing its venue shape. */
  async fetchBalance(): Promise<Record<string, unknown>> {
    await this.ensureSession();
    return this.authedRequest<Record<string, unknown>>('/v3/accounts/', { method: 'GET' });
  }

  /** Retrieve only created/partial orders; settled orders are not open orders. */
  async fetchOpenOrders(params: SmarketsReadParams = {}): Promise<Record<string, unknown>> {
    await this.ensureSession();
    return this.authedRequest<Record<string, unknown>>(
      this.readPath('/v3/orders/', params, [
        ['state', 'created'],
        ['state', 'partial'],
      ]),
      { method: 'GET' },
    );
  }

  /** Retrieve confirmed order executions from the account activity statement. */
  async fetchMyTrades(params: SmarketsReadParams = {}): Promise<Record<string, unknown>> {
    await this.ensureSession();
    return this.authedRequest<Record<string, unknown>>(
      this.readPath('/v3/accounts/activity/', params, [['source', 'order.execute.confirm']]),
      { method: 'GET' },
    );
  }

  /** Smarkets publishes exposure but no position resource; P3 does not derive one. */
  async fetchPositions(): Promise<never> {
    throw new NotSupportedError({
      status: 0,
      code: 'NOT_SUPPORTED',
      message:
        'Smarkets positions are not supported: No positions resource; derivation is not implemented',
      retryable: false,
      exchange: 'smarkets',
    });
  }

  /**
   * Place an order directly at Smarkets using the caller's full account login.
   * `amount` is the caller's own money at risk: back stake for buy orders and lay
   * liability for sell orders. Smarkets `quantity` is the total pot (back + lay),
   * with `pot = quantity / 10,000` currency units. At venue price `p`, the back
   * stake is `quantity * p / 100,000,000` and the lay liability is
   * `quantity * (10,000 - p) / 100,000,000`.
   *
   * Buy example: amount 5 at p=5000 sends quantity 100,000, a 10-unit pot whose
   * back stake is 5. Sell example: amount 5 at p=9000 sends quantity 500,000, a
   * 50-unit pot whose lay liability is 5 (the counterparty's back stake is 45).
   * Quantity is floored so the relevant contribution never exceeds `amount`.
   * Market orders are aggressive `immediate_or_cancel` limits at buy 9999/sell 1.
   *
   * SECURITY: the credentials can access the entire Smarkets account. They and the
   * volatile session token never transit Predictefy, but they do exist in this process.
   * MFA-enabled accounts are rejected because this SDK does not accept MFA secrets.
   * The Smarkets account must also have venue API access or Smarkets will reject it.
   */
  async createOrder(params: SmarketsCreateOrderParams): Promise<SmarketsOrder> {
    const price = orderPrice(params);
    const requestedQuantity = riskToQuantity(params.amount, price, params.side);
    await this.ensureSession();
    const body: Record<string, unknown> = {
      market_id: params.marketId,
      contract_id: params.outcomeId,
      price,
      quantity: requestedQuantity,
      side: params.side === 'buy' ? 'buy' : 'sell',
      type: params.type === 'market' ? 'immediate_or_cancel' : 'good_til_halted',
    };

    // The request carries no client order id, so a repeated call is always a second order.
    const write = this.authedRequest<SmarketsCreateOrderResponse | undefined>('/v3/orders/', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    const raw = await orderWrite(write, 'check your open orders and activity');
    if (!raw?.order_id) {
      throw new NetworkError({
        status: 0,
        code: 'INVALID_RESPONSE',
        message:
          'Smarkets returned no order id. The order may have reached the venue: check your open ' +
          'orders and activity before sending it again.',
        retryable: false,
        exchange: 'smarkets',
      });
    }
    const filled = raw.total_executed_quantity ?? 0;
    const remaining = raw.available_quantity ?? 0;
    const quantity = raw.quantity ?? filled + remaining;
    const side: SmarketsOrder['side'] = raw.side === 'buy' ? 'buy' : 'sell';
    const status: SmarketsOrder['status'] =
      filled > 0 && remaining === 0 ? 'filled' : filled > 0 ? 'open' : 'pending';
    // 2026-12-02: one placed observation after the venue accepts; never changes this result.
    // The stake is in the account's own currency, which the order response does not name.
    this.volume.placed({
      instrumentId: raw.market_id,
      outcomeId: raw.contract_id,
      orderId: String(raw.order_id),
      quantity: sdkVolumeAmount(params.amount, 'account-currency'),
      limitPrice:
        params.type === 'limit' ? sdkVolumeAmount(fromVenueUnits(raw.price), 'probability') : null,
      side: side === 'buy' ? 'back' : 'lay',
      orderType: params.type,
    });

    return {
      id: raw.order_id,
      marketId: raw.market_id,
      outcomeId: raw.contract_id,
      side,
      type: 'limit',
      price: fromVenueUnits(raw.price),
      amount: quantityToRisk(quantity, raw.price, side),
      status,
      filled: quantityToRisk(filled, raw.price, side),
      remaining: quantityToRisk(remaining, raw.price, side),
      timestamp: this.clock(),
    };
  }

  /**
   * Cancel an order directly at Smarkets using the caller's full account login.
   *
   * SECURITY: the credentials and volatile session token stay in this process and
   * are sent only to Smarkets. Neither is logged, persisted, or sent to Predictefy.
   * The Smarkets account must have venue API access.
   */
  async cancelOrder(orderId: string): Promise<SmarketsOrder> {
    await this.ensureSession();
    await this.authedRequest<Record<string, never>>(`/v3/orders/${encodeURIComponent(orderId)}/`, {
      method: 'DELETE',
    });
    const data = await this.authedRequest<SmarketsOrdersResponse>(
      `/v3/orders/?id=${encodeURIComponent(orderId)}&limit=1`,
      { method: 'GET' },
    );
    const raw = data.orders?.[0];
    if (!raw) {
      throw new NotFoundError({
        status: 404,
        code: 'NOT_FOUND',
        message: `Smarkets order not found after cancellation: ${orderId}`,
        retryable: false,
        exchange: 'smarkets',
      });
    }
    const side: SmarketsOrder['side'] = raw.side === 'buy' ? 'buy' : 'sell';
    // 2026-12-02: report cancelled only on cancellation evidence in the readback; an order
    // still open with unfilled quantity is not reported.
    const unfilled = Number(raw.quantity_unfilled);
    const cancelEvidence =
      raw.state === 'cancelled' ||
      raw.state === 'canceled' ||
      (unfilled === 0 && raw.state !== 'filled' && raw.state !== 'settled');
    if (cancelEvidence) {
      this.volume.state({
        orderId: String(raw.id),
        orderState: 'cancelled',
        instrumentId: raw.market_id,
        outcomeId: raw.contract_id,
      });
    }
    return {
      id: raw.id,
      marketId: raw.market_id,
      outcomeId: raw.contract_id,
      side,
      type: orderType(raw.type),
      price: fromVenueUnits(raw.price),
      amount: quantityToRisk(raw.quantity, raw.price, side),
      status: orderStatus(raw.state),
      filled: quantityToRisk(raw.quantity_filled, raw.price, side),
      remaining: quantityToRisk(raw.quantity_unfilled, raw.price, side),
      timestamp: new Date(raw.created_datetime).getTime(),
    };
  }

  private async ensureSession(): Promise<void> {
    if (this.#sessionToken && this.clock() < this.sessionExpiry) return;
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = this.login();
    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  private async login(): Promise<void> {
    const credentials = this.requireCredentials();
    const response = await this.request<SmarketsSessionResponse>('/v3/sessions/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: credentials.email, password: credentials.password }),
    });
    if (response.factor && response.factor !== 'complete') {
      throw new NotSupportedError({
        status: 501,
        code: 'NOT_SUPPORTED',
        message: `Smarkets requested unsupported MFA factor "${response.factor}"`,
        retryable: false,
        exchange: 'smarkets',
      });
    }
    if (!response.token) {
      throw new UnauthorizedError({
        status: 401,
        code: 'AUTHENTICATION_ERROR',
        message: 'Smarkets login succeeded without returning a session token',
        retryable: false,
        exchange: 'smarkets',
      });
    }

    const reportedExpiry = response.stop ? new Date(response.stop).getTime() : NaN;
    this.#sessionToken = response.token;
    this.sessionExpiry = Number.isFinite(reportedExpiry)
      ? reportedExpiry - SESSION_EXPIRY_MARGIN_MS
      : this.clock() + SESSION_TTL_MS - SESSION_EXPIRY_MARGIN_MS;
  }

  private authHeaders(token: string | null = this.#sessionToken): Record<string, string> {
    if (!token) {
      throw new UnauthorizedError({
        status: 401,
        code: 'AUTHENTICATION_ERROR',
        message: 'Smarkets session is unavailable',
        retryable: false,
        exchange: 'smarkets',
      });
    }
    return {
      Authorization: `Session-Token ${token}`,
      'content-type': 'application/json',
    };
  }

  private authedRequest<T>(path: string, init: Omit<RequestInit, 'headers'>): Promise<T> {
    const token = this.#sessionToken;
    return this.request<T>(path, { ...init, headers: this.authHeaders(token) }, token);
  }

  private readPath(
    basePath: string,
    params: SmarketsReadParams,
    requiredFilters: Array<readonly [string, string]>,
  ): string {
    const query = new URLSearchParams(params.cursor?.replace(/^\?/, '') ?? '');
    for (const [key] of requiredFilters) query.delete(key);
    for (const [key, value] of requiredFilters) query.append(key, value);
    if (!params.cursor && params.limit !== undefined) query.set('limit', String(params.limit));
    const encoded = query.toString();
    return encoded ? `${basePath}?${encoded}` : basePath;
  }

  private requireCredentials(): SmarketsVenueCredentials {
    if (this.#credentials?.email && this.#credentials.password) return this.#credentials;
    throw new PredictefyError({
      status: 0,
      code: 'VENUE_CREDENTIALS_REQUIRED',
      message: 'smarkets email and password are required for client-side account access or trading',
      retryable: false,
      exchange: 'smarkets',
    });
  }

  private async request<T>(
    path: string,
    init: RequestInit,
    sessionToken: string | null = null,
  ): Promise<T> {
    let response: Response;
    try {
      // Never forward the login password or session token across an origin redirect.
      response = await this.fetchImpl(`${SMARKETS_BASE_URL}${path}`, {
        ...init,
        redirect: 'error',
      });
    } catch {
      throw new NetworkError({
        status: 0,
        code: 'VENUE_NETWORK_ERROR',
        message: 'Smarkets venue request failed',
        retryable: true,
        exchange: 'smarkets',
      });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (response.ok) return body as T;
    // The venue no longer accepts this session, so the next call signs in again.
    // Only clear the cache when this 401 belongs to the currently active token.
    if (response.status === 401 && sessionToken !== null && this.#sessionToken === sessionToken) {
      this.#sessionToken = null;
      this.sessionExpiry = 0;
    }

    const errorType =
      body &&
      typeof body === 'object' &&
      typeof (body as { error_type?: unknown }).error_type === 'string'
        ? (body as { error_type: string }).error_type
        : 'VENUE_HTTP_ERROR';
    throw mapApiError(response.status, {
      code: errorType,
      message: `Smarkets request failed with ${errorType}`,
      exchange: 'smarkets',
    });
  }
}
