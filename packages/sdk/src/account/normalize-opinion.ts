import { isEpochMs } from '../timestamp.js';
import { subtractDecimal } from '../venue-accounts/lossless-decimal.js';
import type { OpinionOrderData } from '../venue-accounts/opinion.js';
import type { AccountOpenOrderRow } from './types.js';
import {
  asRecord,
  finiteNumberOrNull,
  decimalField,
  identifier,
  lowerStringField,
  stringField,
} from './normalize-shared.js';

const OPINION_ORDER_STATUSES: Readonly<Record<number, string>> = {
  1: 'pending',
  2: 'finished',
  3: 'canceled',
  4: 'expired',
  5: 'failed',
};

function status(raw: OpinionOrderData): string {
  const label = lowerStringField(raw, 'statusEnum');
  if (label) return label;
  const code = raw.status;
  return typeof code === 'number' && Number.isSafeInteger(code)
    ? (OPINION_ORDER_STATUSES[code] ?? String(code))
    : 'unknown';
}

/** Normalize one owner-scoped Opinion order without inventing an unavailable token id. */
export function normalizeOpinionOrder(
  raw: OpinionOrderData,
  accountId = 'owner',
): AccountOpenOrderRow | null {
  if (!asRecord(raw)) return null;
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
    remainingSize:
      originalSize !== null && filledSize !== null
        ? finiteNumberOrNull(subtractDecimal(originalSize, filledSize))
        : null,
    status: status(raw),
    createdAt: isEpochMs(raw.createdAt) ? new Date(raw.createdAt).toISOString() : null,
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
