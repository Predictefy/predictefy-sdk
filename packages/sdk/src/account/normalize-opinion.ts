import type { OpinionOrderData } from '../venue-accounts/opinion.js';
import type { AccountOpenOrderRow } from './types.js';
import { decimalField, lowerStringField, stringField } from './normalize-shared.js';

const OPINION_ORDER_STATUSES: Readonly<Record<number, string>> = {
  1: 'pending',
  2: 'finished',
  3: 'canceled',
  4: 'expired',
  5: 'failed',
};

function identifier(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

// Inclusive epoch-ms bounds for 0001-01-01T00:00:00.000Z..9999-12-31T23:59:59.999Z, the
// four-digit UTC years Postgres accepts. Compared before Date so .5 fractions cannot truncate in.
const MIN_UTC_MS = -62_135_596_800_000;
const MAX_UTC_MS = 253_402_300_799_999;

function timestamp(value: unknown): string | null {
  if (typeof value !== 'number' || !(value >= MIN_UTC_MS && value <= MAX_UTC_MS)) return null;
  return new Date(value).toISOString();
}

function status(raw: OpinionOrderData): string {
  const label = lowerStringField(raw, 'statusEnum');
  if (label) return label;
  const code = raw.status;
  return typeof code === 'number' ? (OPINION_ORDER_STATUSES[code] ?? String(code)) : 'unknown';
}

/** Normalize one owner-scoped Opinion order without inventing an unavailable token id. */
export function normalizeOpinionOrder(
  raw: OpinionOrderData,
  accountId = 'owner',
): AccountOpenOrderRow | null {
  const orderId = stringField(raw, 'orderId');
  const marketId = identifier(raw.marketId);
  if (!orderId || !marketId) return null;
  const originalSize = decimalField(raw, 'orderShares');
  const filledSize = decimalField(raw, 'filledShares');
  const side = raw.side === 1 ? 'buy' : raw.side === 2 ? 'sell' : lowerStringField(raw, 'sideEnum');
  const method = raw.tradingMethod;

  return {
    venue: 'opinion',
    accountId,
    orderId,
    marketId,
    canonicalMarketId: `opinion:${marketId}`,
    // The owner-order schema exposes a label/side, but no outcome token id.
    outcomeId: null,
    side: side === 'buy' || side === 'sell' ? side : null,
    orderType: method === 1 ? 'market' : method === 2 ? 'limit' : null,
    limitPrice: decimalField(raw, 'price'),
    originalSize,
    filledSize,
    remainingSize: originalSize !== null && filledSize !== null ? originalSize - filledSize : null,
    status: status(raw),
    createdAt: timestamp(raw.createdAt),
    updatedAt: null,
    raw,
  };
}

/** Normalize an Opinion order page, dropping only rows missing required ids. */
export function normalizeOpinionOrders(
  rows: OpinionOrderData[],
  accountId = 'owner',
): AccountOpenOrderRow[] {
  return rows.flatMap((row) => {
    const normalized = normalizeOpinionOrder(row, accountId);
    return normalized ? [normalized] : [];
  });
}
