import { NetworkError, ValidationError } from '../errors.js';
import type { PolymarketUsOrder, PolymarketUsVenueCredentials } from './types.js';
import { buildQuery, finiteNumber } from './shared.js';

export type PmusTimeInForceShort = 'GTC' | 'IOC' | 'FOK';
export type PmusTimeInForceWire =
  | 'TIME_IN_FORCE_GOOD_TILL_CANCEL'
  | 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL'
  | 'TIME_IN_FORCE_FILL_OR_KILL';
export type PmusOrderIntent =
  | 'ORDER_INTENT_BUY_LONG'
  | 'ORDER_INTENT_SELL_LONG'
  | 'ORDER_INTENT_BUY_SHORT'
  | 'ORDER_INTENT_SELL_SHORT';

export interface PolymarketUsReadOptions {
  /** Optional transient caller credentials; never retained on the client instance. */
  credentials?: PolymarketUsVenueCredentials;
}
export interface PolymarketUsOpenOrdersOptions extends PolymarketUsReadOptions {
  marketId?: string;
  limit?: number;
  cursor?: string;
}
export type PolymarketUsPositionsOptions = PolymarketUsOpenOrdersOptions;
export type PolymarketUsFillsOptions = PolymarketUsOpenOrdersOptions;

export interface PmusReadTransport {
  readonly venue: string;
  readonly exchange: string;
  readonly label: string;
  readonly clock: () => number;
  resolveCredentials(override?: PolymarketUsVenueCredentials): {
    credentials: PolymarketUsVenueCredentials;
    transient: boolean;
  };
  request(
    method: 'GET' | 'POST',
    path: string,
    credentials: PolymarketUsVenueCredentials,
    body?: unknown,
  ): Promise<unknown>;
  onOrderLoaded?: (orderId: string, slug: string, order: PolymarketUsOrder) => void;
}

const MIN_PRICE = 0.01;
const MAX_PRICE = 0.99;
const PMUS_INTENTS = new Set<string>([
  'ORDER_INTENT_BUY_LONG',
  'ORDER_INTENT_SELL_LONG',
  'ORDER_INTENT_BUY_SHORT',
  'ORDER_INTENT_SELL_SHORT',
]);
const STATUS_MAP: ReadonlyMap<string, PolymarketUsOrder['status']> = new Map([
  ['ORDER_STATE_FILLED', 'filled'],
  ['ORDER_STATE_CANCELED', 'canceled'],
  ['ORDER_STATE_EXPIRED', 'canceled'],
  ['ORDER_STATE_REJECTED', 'rejected'],
  ['ORDER_STATE_NEW', 'open'],
  ['ORDER_STATE_PARTIALLY_FILLED', 'open'],
  ['ORDER_STATE_REPLACED', 'open'],
]);

export function isPmusRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function pmusBadInput(exchange: string, message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange,
  });
}
export function pmusBadResponse(exchange: string, message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message,
    retryable: false,
    exchange,
  });
}
const TIF_MAP: ReadonlyMap<string, { wire: PmusTimeInForceWire; short: PmusTimeInForceShort }> =
  new Map([
    ['GTC', { wire: 'TIME_IN_FORCE_GOOD_TILL_CANCEL', short: 'GTC' }],
    ['IOC', { wire: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL', short: 'IOC' }],
    ['FOK', { wire: 'TIME_IN_FORCE_FILL_OR_KILL', short: 'FOK' }],
  ]);
export function resolvePmusTimeInForce(
  exchange: string,
  value: unknown,
  label = exchange,
): { wire: PmusTimeInForceWire; short: PmusTimeInForceShort } {
  if (value === undefined) return TIF_MAP.get('GTC')!;
  const resolved = typeof value === 'string' ? TIF_MAP.get(value) : undefined;
  if (resolved) return resolved;
  throw pmusBadInput(exchange, `${label} timeInForce must be GTC, IOC, or FOK`);
}
export function parsePmusOptionalText(
  exchange: string,
  value: unknown,
  name: string,
  label = exchange,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() !== value || !value || hasControl(value)) {
    throw pmusBadInput(exchange, `${label} ${name} must be a non-empty string`);
  }
  return value;
}
export function parsePmusOptionalLimit(
  exchange: string,
  value: unknown,
  label = exchange,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1_000) {
    throw pmusBadInput(exchange, `${label} limit must be an integer between 1 and 1000`);
  }
  return value;
}
export function parsePmusIntent(value: unknown): PmusOrderIntent | null {
  if (typeof value !== 'string' || !PMUS_INTENTS.has(value)) return null;
  if (value === 'ORDER_INTENT_BUY_LONG' || value === 'ORDER_INTENT_SELL_LONG') return value;
  return value === 'ORDER_INTENT_BUY_SHORT' ? value : 'ORDER_INTENT_SELL_SHORT';
}
export function pmusAmountValue(value: unknown): number | null {
  if (isPmusRecord(value)) {
    return value.currency !== undefined && value.currency !== 'USD'
      ? null
      : finiteNumber(value.value);
  }
  return finiteNumber(value);
}
export function parsePmusIsoOrMs(value: unknown, fallbackMs: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.round(value * 1_000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return fallbackMs;
}

function parseOrderId(exchange: string, orderId: unknown, label: string): string {
  const valid =
    typeof orderId === 'string' &&
    orderId.length > 0 &&
    orderId.length <= 512 &&
    orderId.trim() === orderId &&
    orderId !== '.' &&
    orderId !== '..' &&
    !/[/\\?#]/.test(orderId) &&
    !hasControl(orderId);
  if (!valid) throw pmusBadInput(exchange, `${label} orderId is invalid`);
  return orderId;
}

function mapStatus(state: unknown): PolymarketUsOrder['status'] {
  return typeof state === 'string' ? (STATUS_MAP.get(state) ?? 'pending') : 'pending';
}

function parseWireOrder(
  exchange: string,
  label: string,
  raw: unknown,
  clockMs: number,
  expectedId?: string,
): { slug: string; order: PolymarketUsOrder } {
  if (!isPmusRecord(raw)) throw pmusBadResponse(exchange, `${label} order payload is malformed`);
  const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
  if (expectedId !== undefined && rawId !== undefined && rawId !== expectedId) {
    throw pmusBadResponse(exchange, `${label} order response id mismatches requested orderId`);
  }
  const id = rawId ?? expectedId;
  const slug = typeof raw.marketSlug === 'string' && raw.marketSlug.trim() ? raw.marketSlug : '';
  const intent = parsePmusIntent(raw.intent);
  const longPrice = pmusAmountValue(raw.price);
  const amount = finiteNumber(raw.quantity);
  const validCore =
    Boolean(id && slug && intent) &&
    longPrice !== null &&
    longPrice >= MIN_PRICE &&
    longPrice <= MAX_PRICE &&
    amount !== null &&
    amount > 0;
  if (!validCore || !id || !intent || longPrice === null || amount === null) {
    throw pmusBadResponse(exchange, `${label} order payload omitted required fields`);
  }
  const isShort = intent === 'ORDER_INTENT_BUY_SHORT' || intent === 'ORDER_INTENT_SELL_SHORT';
  const side: 'buy' | 'sell' =
    intent === 'ORDER_INTENT_BUY_LONG' || intent === 'ORDER_INTENT_BUY_SHORT' ? 'buy' : 'sell';
  const userPrice = isShort ? Number((1 - longPrice).toFixed(15)) : longPrice;
  const filled =
    raw.cumQuantity === undefined || raw.cumQuantity === '' ? 0 : finiteNumber(raw.cumQuantity);
  if (filled === null || filled < 0 || filled > amount) {
    throw pmusBadResponse(exchange, `${label} order payload has invalid filled quantity`);
  }
  const leavesRaw =
    raw.leavesQuantity === undefined || raw.leavesQuantity === ''
      ? Math.max(0, Number((amount - filled).toFixed(12)))
      : finiteNumber(raw.leavesQuantity);
  if (leavesRaw === null || leavesRaw < 0) {
    throw pmusBadResponse(exchange, `${label} order payload has invalid remaining quantity`);
  }
  return {
    slug,
    order: {
      id,
      marketId: slug,
      outcomeId: isShort ? `${slug}:short` : `${slug}:long`,
      side,
      type: 'limit',
      price: userPrice,
      amount,
      status: mapStatus(raw.state),
      filled,
      remaining: leavesRaw,
      timestamp: parsePmusIsoOrMs(raw.updateTime ?? raw.createTime ?? raw.createdAt, clockMs),
    },
  };
}

export async function fetchPmusOrder(
  transport: PmusReadTransport,
  orderId: string,
  opts?: PolymarketUsReadOptions,
): Promise<PolymarketUsOrder> {
  const id = parseOrderId(transport.exchange, orderId, transport.label);
  const { credentials, transient } = transport.resolveCredentials(opts?.credentials);
  const raw = await transport.request('GET', `/v1/order/${encodeURIComponent(id)}`, credentials);
  if (!isPmusRecord(raw) || !isPmusRecord(raw.order)) {
    throw pmusBadResponse(transport.exchange, `${transport.label} order lookup omitted order`);
  }
  const parsed = parseWireOrder(
    transport.exchange,
    transport.label,
    raw.order,
    transport.clock(),
    id,
  );
  if (!transient) transport.onOrderLoaded?.(id, parsed.slug, parsed.order);
  return parsed.order;
}

function mergePmusOpenOrdersOptions(
  exchange: string,
  label: string,
  marketIdOrOpts?: string | PolymarketUsOpenOrdersOptions,
  maybeOpts?: PolymarketUsOpenOrdersOptions,
): PolymarketUsOpenOrdersOptions {
  if (maybeOpts !== undefined && !isPmusRecord(maybeOpts)) {
    throw pmusBadInput(exchange, `${label} open orders options must be an object`);
  }
  const second: PolymarketUsOpenOrdersOptions = maybeOpts ?? {};
  if (typeof marketIdOrOpts === 'string') {
    return { ...second, marketId: marketIdOrOpts };
  }
  if (marketIdOrOpts !== undefined && !isPmusRecord(marketIdOrOpts)) {
    throw pmusBadInput(exchange, `${label} marketId or options must be a string or object`);
  }
  const first: PolymarketUsOpenOrdersOptions = marketIdOrOpts ?? {};
  return {
    marketId: second.marketId !== undefined ? second.marketId : first.marketId,
    limit: second.limit !== undefined ? second.limit : first.limit,
    cursor: second.cursor !== undefined ? second.cursor : first.cursor,
    credentials: second.credentials !== undefined ? second.credentials : first.credentials,
  };
}

export async function fetchPmusOpenOrders(
  transport: PmusReadTransport,
  marketIdOrOpts?: string | PolymarketUsOpenOrdersOptions,
  maybeOpts?: PolymarketUsOpenOrdersOptions,
): Promise<PolymarketUsOrder[]> {
  const opts = mergePmusOpenOrdersOptions(
    transport.exchange,
    transport.label,
    marketIdOrOpts,
    maybeOpts,
  );
  const slug = parsePmusOptionalText(
    transport.exchange,
    opts.marketId,
    'marketId',
    transport.label,
  );
  const limit = parsePmusOptionalLimit(transport.exchange, opts.limit, transport.label);
  const cursor = parsePmusOptionalText(transport.exchange, opts.cursor, 'cursor', transport.label);
  const { credentials } = transport.resolveCredentials(opts.credentials);
  const query = buildQuery({ slugs: slug, limit, cursor });
  const raw = await transport.request(
    'GET',
    `/v1/orders/open${query ? `?${query}` : ''}`,
    credentials,
  );
  if (!isPmusRecord(raw) || !Array.isArray(raw.orders)) {
    throw pmusBadResponse(transport.exchange, `${transport.label} open orders omitted orders list`);
  }
  const now = transport.clock();
  const out: PolymarketUsOrder[] = [];
  for (let i = 0; i < raw.orders.length; i += 1) {
    if (!Object.hasOwn(raw.orders, i)) {
      throw pmusBadResponse(transport.exchange, `${transport.label} open orders list is sparse`);
    }
    out.push(parseWireOrder(transport.exchange, transport.label, raw.orders[i], now).order);
  }
  return out;
}
