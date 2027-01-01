import { formatUnits, getAddress } from 'ethers';
import { NetworkError, ValidationError } from '../errors.js';

const UINT256_MAX = (1n << 256n) - 1n;
const UINT_RE = /^\d+$/;

export type ObOrderStatus = 'pending' | 'open' | 'filled' | 'canceled' | 'rejected';

export interface ObRawOrder {
  trader: string;
  marketId: string;
  outcomeId: 0 | 1;
  side: 0 | 1;
  amount: string;
  price: string;
  minFillAmount: string;
  nonce: string;
  expiration: string;
}

export interface ObNormalizedOrder {
  id: string;
  marketId: string;
  outcomeId: string;
  side: 'buy' | 'sell';
  type: 'limit';
  price: number;
  amount: number;
  status: ObOrderStatus;
  filled: number;
  remaining: number;
  timestamp: number;
  txHash: null;
  chain: 'bsc';
}

export interface ObStoredOrderResponse {
  orderHash?: string;
  order?: Partial<ObRawOrder>;
  status?: string;
  filledAmount?: unknown;
  remainingAmount?: unknown;
  createdAt?: string;
  updatedAt?: string;
  token?: { decimals?: unknown };
}

export interface LoadObStoredOrderArgs {
  venue: string;
  exchange: string;
  chainId: number;
  orderId: string;
  orderHashLower: string;
  fetchOrderEnvelope: () => Promise<ObStoredOrderResponse | { data?: ObStoredOrderResponse }>;
  hashOrder: (order: ObRawOrder) => string;
  resolveMarketDecimals: (marketId: number) => Promise<number>;
  clock: () => number;
}

function obValidation(exchange: string, message: string): ValidationError {
  return new ValidationError({
    status: 400,
    code: 'BAD_REQUEST',
    message,
    retryable: false,
    exchange,
  });
}

function obInvalidResponse(exchange: string, message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'INVALID_RESPONSE',
    message,
    retryable: false,
    exchange,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Unwrap an optional `{ data }` envelope returned by Order Book REST endpoints. */
export function unwrapObEnvelope<T>(body: T | { data?: T }): T {
  if (body && typeof body === 'object' && 'data' in body && body.data !== undefined) {
    return body.data;
  }
  return body as T;
}

/** Order hashes are hex, so one lowercase spelling keys every cache access. */
export function canonicalOrderHash(id: string): string {
  const len = id.length;
  if (len === 0) return id;
  const first = id.charCodeAt(0);
  const last = id.charCodeAt(len - 1);
  const trimmed = first > 32 && first < 127 && last > 32 && last < 127 ? id : id.trim();
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c >= 65 && c <= 90) return trimmed.toLowerCase();
  }
  return trimmed;
}

/** Canonical Order Book ids shared by cached and reloaded order paths. */
export function canonicalObOrderIds(
  venue: string,
  chainId: number,
  marketId: number | string,
  outcomeId: number,
): { marketId: string; outcomeId: string } {
  const market = `${venue}:ob:${chainId}:${marketId}`;
  return { marketId: market, outcomeId: `${market}:${outcomeId}` };
}

export function normalizeObOrderStatus(status: string | undefined): ObOrderStatus {
  if (!status) return 'open';
  switch (status) {
    case 'open':
      return 'open';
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
      break;
  }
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

export function parseObOrderUint(exchange: string, value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !UINT_RE.test(value)) {
    throw obInvalidResponse(exchange, `${exchange} order ${label} is malformed`);
  }
  const parsed = BigInt(value);
  if (parsed > UINT256_MAX) {
    throw obInvalidResponse(exchange, `${exchange} order ${label} exceeds uint256`);
  }
  return parsed;
}

export function parseObUintString(exchange: string, value: number | string, label: string): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw obValidation(exchange, `${label} must be an unsigned integer`);
    }
    return String(value);
  }
  if (typeof value !== 'string' || !UINT_RE.test(value)) {
    throw obValidation(exchange, `${label} must be an unsigned integer`);
  }
  const parsed = BigInt(value);
  if (parsed > UINT256_MAX) throw obValidation(exchange, `${label} exceeds uint256`);
  return parsed.toString();
}

export function checkedObTrader(exchange: string, trader: string): string {
  if (typeof trader !== 'string') {
    throw obValidation(exchange, `${exchange} trader must be a valid EVM address`);
  }
  try {
    return getAddress(trader);
  } catch {
    throw obValidation(exchange, `${exchange} trader must be a valid EVM address`);
  }
}

export function parseObStoredRawOrder(exchange: string, raw: unknown): ObRawOrder {
  if (!isPlainRecord(raw)) {
    throw obValidation(exchange, `${exchange} order lookup did not return the original order`);
  }
  const outcomeId = Number(raw.outcomeId);
  const side = Number(raw.side);
  if ((outcomeId !== 0 && outcomeId !== 1) || (side !== 0 && side !== 1)) {
    throw obValidation(exchange, `${exchange} order lookup returned invalid side or outcome`);
  }
  return {
    trader: checkedObTrader(exchange, String(raw.trader ?? '')),
    marketId: parseObUintString(exchange, String(raw.marketId ?? ''), `${exchange} marketId`),
    outcomeId: outcomeId as 0 | 1,
    side: side as 0 | 1,
    amount: parseObUintString(exchange, String(raw.amount ?? ''), `${exchange} amount`),
    price: parseObUintString(exchange, String(raw.price ?? ''), `${exchange} price`),
    minFillAmount: parseObUintString(
      exchange,
      String(raw.minFillAmount ?? '0'),
      `${exchange} minFillAmount`,
    ),
    nonce: parseObUintString(exchange, String(raw.nonce ?? ''), `${exchange} nonce`),
    expiration: parseObUintString(exchange, String(raw.expiration ?? ''), `${exchange} expiration`),
  };
}

/** Pure quantity evaluator for stored Order Book orders with strict conservation bounds. */
export function resolveObOrderQuantities(args: {
  exchange: string;
  amountBig: bigint;
  status: ObOrderStatus;
  parsedFilled?: bigint;
  parsedRemaining?: bigint;
}): { filledBig: bigint; remainingBig: bigint } {
  const { exchange, amountBig, status, parsedFilled, parsedRemaining } = args;
  if (amountBig < 0n) {
    throw obInvalidResponse(exchange, `${exchange} order amount is malformed`);
  }
  if (parsedFilled !== undefined && (parsedFilled < 0n || parsedFilled > amountBig)) {
    throw obInvalidResponse(exchange, `${exchange} order filledAmount exceeds order amount`);
  }
  if (parsedRemaining !== undefined && (parsedRemaining < 0n || parsedRemaining > amountBig)) {
    throw obInvalidResponse(exchange, `${exchange} order remainingAmount exceeds order amount`);
  }
  if (
    parsedFilled !== undefined &&
    parsedRemaining !== undefined &&
    parsedFilled + parsedRemaining > amountBig
  ) {
    throw obInvalidResponse(
      exchange,
      `${exchange} order filledAmount plus remainingAmount exceeds order amount`,
    );
  }
  const terminalUnfilled = status === 'canceled' || status === 'rejected';
  if (parsedFilled !== undefined) {
    const remainingBig = terminalUnfilled
      ? 0n
      : parsedRemaining !== undefined
        ? parsedRemaining
        : amountBig - parsedFilled;
    return { filledBig: parsedFilled, remainingBig };
  }
  if (parsedRemaining !== undefined) {
    return terminalUnfilled
      ? { filledBig: 0n, remainingBig: 0n }
      : { filledBig: amountBig - parsedRemaining, remainingBig: parsedRemaining };
  }
  if (status === 'filled') return { filledBig: amountBig, remainingBig: 0n };
  if (terminalUnfilled) return { filledBig: 0n, remainingBig: 0n };
  return { filledBig: 0n, remainingBig: amountBig };
}

/** Fetch, hash-verify, bounds-check, and normalize a single stored Order Book order. */
export async function loadObStoredOrder(
  args: LoadObStoredOrderArgs,
): Promise<{ order: ObRawOrder; normalized: ObNormalizedOrder }> {
  if (typeof args.orderId !== 'string' || args.orderId.trim().length === 0) {
    throw obValidation(args.exchange, `${args.exchange} orderId must be an order hash`);
  }
  const raw = unwrapObEnvelope(await args.fetchOrderEnvelope());
  if (!isPlainRecord(raw)) {
    throw obValidation(
      args.exchange,
      `${args.exchange} order lookup did not return the original order`,
    );
  }
  const order = parseObStoredRawOrder(args.exchange, raw.order);
  const orderHash = args.hashOrder(order);
  if (canonicalOrderHash(orderHash) !== args.orderHashLower) {
    throw obValidation(
      args.exchange,
      `${args.exchange} order payload does not match the requested order hash`,
    );
  }
  const tokenObj = isPlainRecord(raw.token) ? raw.token : undefined;
  const inlineDec =
    tokenObj &&
    typeof tokenObj.decimals === 'number' &&
    Number.isSafeInteger(tokenObj.decimals) &&
    tokenObj.decimals >= 0 &&
    tokenObj.decimals <= 36
      ? tokenObj.decimals
      : undefined;
  const decimals = inlineDec ?? (await args.resolveMarketDecimals(Number(order.marketId)));
  const amountBig = BigInt(order.amount);
  const status = normalizeObOrderStatus(typeof raw.status === 'string' ? raw.status : undefined);
  const parsedFilled =
    raw.filledAmount !== undefined && raw.filledAmount !== null
      ? parseObOrderUint(args.exchange, raw.filledAmount, 'filledAmount')
      : undefined;
  const parsedRemaining =
    raw.remainingAmount !== undefined && raw.remainingAmount !== null
      ? parseObOrderUint(args.exchange, raw.remainingAmount, 'remainingAmount')
      : undefined;
  const { filledBig, remainingBig } = resolveObOrderQuantities({
    exchange: args.exchange,
    amountBig,
    status,
    parsedFilled,
    parsedRemaining,
  });
  const amount = Number(formatUnits(amountBig, decimals));
  const filled = Number(formatUnits(filledBig, decimals));
  const remaining = Number(formatUnits(remainingBig, decimals));
  const price = Number(formatUnits(order.price, 18));
  const rawTs =
    typeof raw.updatedAt === 'string'
      ? raw.updatedAt
      : typeof raw.createdAt === 'string'
        ? raw.createdAt
        : undefined;
  const parsedTs = rawTs ? Date.parse(rawTs) : Number.NaN;
  const responseId =
    typeof raw.orderHash === 'string' && raw.orderHash.trim().length > 0
      ? raw.orderHash
      : args.orderId;
  const normalized: ObNormalizedOrder = {
    id: responseId,
    ...canonicalObOrderIds(args.venue, args.chainId, order.marketId, order.outcomeId),
    side: order.side === 0 ? 'buy' : 'sell',
    type: 'limit',
    price,
    amount,
    status,
    filled,
    remaining,
    timestamp: Number.isFinite(parsedTs) ? parsedTs : args.clock(),
    txHash: null,
    chain: 'bsc',
  };
  return { order, normalized };
}
