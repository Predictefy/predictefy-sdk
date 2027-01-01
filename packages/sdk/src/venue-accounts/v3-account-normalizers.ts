import type {
  AccountBalanceRow,
  AccountFillRow,
  AccountOpenOrderRow,
  AccountPositionRow,
} from '../account/types.js';
import { NetworkError } from '../errors.js';
import { finiteNumber } from './shared.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidResponse(exchange: string, message: string): NetworkError {
  return new NetworkError({
    status: 0,
    code: 'VENUE_INVALID_RESPONSE',
    message,
    retryable: false,
    exchange,
  });
}

function nonEmptyStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function timestampIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1_000_000_000_000 ? Math.round(value * 1_000) : Math.round(value);
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  return null;
}

function flattenList(
  raw: unknown,
  field: string,
  exchange: string,
): Array<{ accountId: string; item: unknown }> {
  const pushDense = (
    arr: unknown[],
    accountId: string,
    out: Array<{ accountId: string; item: unknown }>,
  ) => {
    for (let i = 0; i < arr.length; i += 1) {
      if (!Object.hasOwn(arr, i)) throw invalidResponse(exchange, `${field} list is sparse`);
      out.push({ accountId, item: arr[i] });
    }
  };
  const out: Array<{ accountId: string; item: unknown }> = [];
  if (Array.isArray(raw)) {
    pushDense(raw, 'owner', out);
    return out;
  }
  if (!isRecord(raw)) throw invalidResponse(exchange, `${field} response is malformed`);
  if (Array.isArray(raw[field])) {
    pushDense(raw[field], 'owner', out);
    return out;
  }
  for (const [key, val] of Object.entries(raw)) {
    if (!Array.isArray(val)) throw invalidResponse(exchange, `${field} response has invalid shape`);
    pushDense(val, key, out);
  }
  return out;
}

export function normalizeV3Balances(
  raw: unknown,
  venue: string,
  accountId: string,
  asOf: string,
): AccountBalanceRow[] {
  if (!isRecord(raw)) throw invalidResponse(venue, 'balance response is malformed');
  const total = finiteNumber(raw.balance);
  const available = raw.available === undefined ? total : finiteNumber(raw.available);
  const locked =
    raw.locked === undefined
      ? total !== null && available !== null
        ? Math.max(0, Number((total - available).toFixed(8)))
        : null
      : finiteNumber(raw.locked);
  if (
    total === null ||
    total < 0 ||
    available === null ||
    available < 0 ||
    locked === null ||
    locked < 0
  ) {
    throw invalidResponse(venue, 'balance response omitted valid non-negative balance');
  }
  return [
    {
      venue,
      accountId,
      currency: nonEmptyStr(raw.currency) ?? 'USD',
      kind: 'cash',
      total,
      available,
      locked,
      asOf,
      raw,
    },
  ];
}

export function normalizeV3Positions(
  raw: unknown,
  venue: string,
  asOf: string,
): AccountPositionRow[] {
  return flattenList(raw, 'positions', venue).map(({ accountId, item }): AccountPositionRow => {
    if (!isRecord(item)) throw invalidResponse(venue, 'position row is malformed');
    const outcomeId = nonEmptyStr(item.outcomeId);
    const marketId = nonEmptyStr(item.marketId) ?? outcomeId;
    const size = finiteNumber(item.qty ?? item.quantity ?? item.size);
    if (!marketId || size === null || size < 0) {
      throw invalidResponse(venue, 'position row omitted required fields');
    }
    const cost = finiteNumber(item.cost);
    const avg =
      finiteNumber(item.avgPrice ?? item.avgCost) ??
      (cost !== null && size > 0 ? Number((cost / size).toFixed(6)) : null);
    const mark = finiteNumber(item.last ?? item.markPrice);
    return {
      venue,
      accountId,
      positionId: nonEmptyStr(item.positionId ?? item.id),
      marketId,
      canonicalMarketId: `${venue}:${marketId}`,
      outcomeId,
      side: null,
      size,
      avgEntryPrice: avg !== null && avg >= 0 && avg <= 1 ? avg : null,
      markPrice: mark !== null && mark >= 0 && mark <= 1 ? mark : null,
      unrealizedPnl: finiteNumber(item.unrealizedPnl),
      realizedPnl: finiteNumber(item.realizedPnl),
      status: size > 0 ? 'open' : 'resolved',
      asOf,
      raw: item,
    };
  });
}

export function normalizeV3OpenOrders(
  raw: unknown,
  venue: string,
  defaultStatus: string,
): AccountOpenOrderRow[] {
  return flattenList(raw, 'orders', venue).map(({ accountId, item }): AccountOpenOrderRow => {
    if (!isRecord(item)) throw invalidResponse(venue, 'order row is malformed');
    const orderId = nonEmptyStr(item.orderId ?? item.id);
    const outcomeId = nonEmptyStr(item.outcomeId);
    const marketId = nonEmptyStr(item.marketId) ?? outcomeId;
    const price = finiteNumber(item.price);
    const originalSize = finiteNumber(item.originalQty ?? item.qty);
    const remainingSize = finiteNumber(item.remaining ?? item.qty);
    if (
      !orderId ||
      !marketId ||
      price === null ||
      price <= 0 ||
      price >= 1 ||
      originalSize === null ||
      originalSize <= 0 ||
      remainingSize === null ||
      remainingSize < 0 ||
      remainingSize > originalSize
    ) {
      throw invalidResponse(venue, 'order row omitted required fields');
    }
    const sideText = typeof item.side === 'string' ? item.side.trim().toLowerCase() : '';
    return {
      venue,
      accountId,
      orderId,
      marketId,
      canonicalMarketId: `${venue}:${marketId}`,
      outcomeId,
      side: sideText === 'buy' || sideText === 'sell' ? sideText : null,
      orderType: 'limit',
      limitPrice: price,
      originalSize,
      filledSize: Number((originalSize - remainingSize).toFixed(8)),
      remainingSize,
      status: (nonEmptyStr(item.status) ?? defaultStatus).toLowerCase(),
      createdAt: timestampIso(item.createdAt ?? item.timestamp),
      updatedAt: timestampIso(item.updatedAt),
      raw: item,
    };
  });
}

export function normalizeV3Fills(raw: unknown, venue: string): AccountFillRow[] {
  return flattenList(raw, 'fills', venue).map(({ accountId, item }): AccountFillRow => {
    if (!isRecord(item)) throw invalidResponse(venue, 'fill row is malformed');
    const outcomeId = nonEmptyStr(item.outcomeId);
    const marketId = nonEmptyStr(item.marketId) ?? outcomeId;
    const price = finiteNumber(item.price);
    const size = finiteNumber(item.qty ?? item.size);
    if (!marketId || price === null || price < 0 || price > 1 || size === null || size <= 0) {
      throw invalidResponse(venue, 'fill row omitted required fields');
    }
    const fee = item.fee === undefined || item.fee === null ? null : finiteNumber(item.fee);
    if (item.fee !== undefined && item.fee !== null && (fee === null || fee < 0)) {
      throw invalidResponse(venue, 'fill row has invalid fee');
    }
    const sideText = typeof item.side === 'string' ? item.side.trim().toLowerCase() : '';
    return {
      venue,
      accountId,
      fillId: nonEmptyStr(item.fillId ?? item.id),
      orderId: nonEmptyStr(item.orderId),
      marketId,
      canonicalMarketId: `${venue}:${marketId}`,
      outcomeId,
      side: sideText === 'buy' || sideText === 'sell' ? sideText : null,
      price,
      size,
      fee,
      filledAt: timestampIso(item.timestamp ?? item.filledAt ?? item.createdAt),
      txHash: null,
      raw: item,
    };
  });
}
