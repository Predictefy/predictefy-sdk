import type { PredictfunOrderData } from '../venue-accounts/predictfun.js';
import type { AccountOpenOrderRow } from './types.js';
import { asRecord, identifier, lowerStringField, stringField } from './normalize-shared.js';

// A uint256 has at most 78 decimal digits. Bound parsing before allocating a BigInt.
function amountText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 78 &&
    /^\d+$/.test(value) &&
    BigInt(value) < 1n << 256n
  );
}

/** Predict.fun order amounts use the venue's 18-decimal CTF units. */
function fixed18(value: unknown): number | null {
  if (!amountText(value)) return null;
  const padded = value.padStart(19, '0');
  const whole = padded.slice(0, -18);
  const fraction = padded.slice(-18).replace(/0+$/, '');
  const parsed = Number(fraction ? `${whole}.${fraction}` : whole);
  return Number.isFinite(parsed) ? parsed : null;
}

function limitPrice(order: Record<string, unknown> | null, side: 'buy' | 'sell' | null) {
  if (!order || !side) return null;
  const maker = order.makerAmount;
  const taker = order.takerAmount;
  if (!amountText(maker) || !amountText(taker)) return null;
  const numerator = BigInt(side === 'buy' ? maker : taker);
  const denominator = BigInt(side === 'buy' ? taker : maker);
  if (numerator === 0n || denominator === 0n) return null;
  const precision = 1_000_000_000_000_000n;
  const rounded = (numerator * precision + denominator / 2n) / denominator;
  return Number(rounded) / Number(precision);
}

/** Normalize one owner order while preserving the complete venue row as evidence. */
export function normalizePredictfunOrder(
  raw: PredictfunOrderData,
  accountId = 'owner',
): AccountOpenOrderRow | null {
  if (!asRecord(raw)) return null;
  const orderId = stringField(raw, 'id');
  const marketId = identifier(raw.marketId);
  if (!orderId || !marketId) return null;

  const order = asRecord(raw.order);
  const rawSide = order?.side;
  const side = rawSide === 0 ? 'buy' : rawSide === 1 ? 'sell' : null;
  const strategy = lowerStringField(raw, 'strategy');
  const originalSize = fixed18(raw.amount);
  const filledSize = fixed18(raw.amountFilled);

  return {
    venue: 'predictfun',
    accountId,
    orderId,
    marketId,
    canonicalMarketId: `predictfun:${marketId}`,
    outcomeId: order ? stringField(order, 'tokenId') : null,
    side,
    orderType: strategy === 'limit' ? 'limit' : strategy === 'market' ? 'market' : null,
    limitPrice: strategy === 'limit' ? limitPrice(order, side) : null,
    originalSize,
    filledSize,
    remainingSize: originalSize !== null && filledSize !== null ? originalSize - filledSize : null,
    status: lowerStringField(raw, 'status') ?? 'unknown',
    // The documented owner-order response exposes no creation/update timestamps.
    createdAt: null,
    updatedAt: null,
    raw,
  };
}
