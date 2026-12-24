// Pure boundary validator for a multi-order batch. It never throws: any malformed input
// returns { ok: false } so callers fail closed. No I/O. The only venue knowledge is how a sell is
// collateralized. Notional math is exact decimal (scaled-decimal.ts), so size 3 at price 0.1 meets
// a cap of 0.3.
import { isKalshi } from '../account/registry.js';
import {
  addScaled,
  compareScaled,
  mulScaled,
  scaledToNumber,
  toScaledDecimal,
  type ScaledDecimal,
} from './scaled-decimal.js';

/** Hard venue ceiling for one signed batch. Bounds may lower it, never raise it. */
export const MAX_BATCH_ORDERS = 15;

export interface BatchOrderBounds {
  /** Integer 1..15. Defaults to 15. */
  maxBatch?: number;
  /** Finite positive cap on the summed opening collateral across the batch. Required. */
  maxGrossNotional: number;
  /** Venue the batch trades on. Without it, a `sell` reserves the larger of price and 1 - price. */
  venue?: string;
}

export type BatchRejectCode =
  | 'bad_bounds'
  | 'not_array'
  | 'empty'
  | 'too_many'
  | 'malformed_order'
  | 'blank_id'
  | 'duplicate_id'
  | 'bad_size'
  | 'bad_price'
  | 'bad_side'
  | 'notional_exceeds_cap';

export type BatchCheck =
  | { ok: true; ids: string[]; grossNotional: number }
  | { ok: false; code: BatchRejectCode; index?: number };

const reject = (code: BatchRejectCode, index?: number): BatchCheck =>
  index === undefined ? { ok: false, code } : { ok: false, code, index };

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * Exact USD an order can lock. A sell that passes `isKalshi` can open the opposite side, so it locks
 * 1 - price per contract. `price` is the price of the order's own outcome, so YES and NO follow the
 * same rule. A sell with no known venue takes the larger leg, because it could be that venue.
 * Every other order locks its price. Caller guarantees finite positive `size` and `price`.
 */
export function openingCollateral(
  order: { side?: unknown; size: number; price: number },
  venue?: string,
): ScaledDecimal {
  const price = toScaledDecimal(order.price);
  let locked = price;
  if (order.side === 'sell' && (venue === undefined || isKalshi(venue))) {
    const complement = { units: 10n ** BigInt(price.scale) - price.units, scale: price.scale };
    // A price of 1 or more has no positive complement, so it keeps the full price.
    if (complement.units > 0n && (venue !== undefined || compareScaled(complement, price) > 0)) {
      locked = complement;
    }
  }
  return mulScaled(toScaledDecimal(order.size), locked);
}

/**
 * Each order needs a unique non-blank `id` (salt or client id), plus positive finite `size` and
 * `price`. `side` must be 'buy' or 'sell' when present, and an `isKalshi` venue requires it. Without a
 * side, other batches count size * price.
 */
export function validateOrderBatch(raw: unknown, bounds: BatchOrderBounds): BatchCheck {
  try {
    if (bounds === null || typeof bounds !== 'object') return reject('bad_bounds');
    const maxBatch = bounds.maxBatch ?? MAX_BATCH_ORDERS;
    if (!Number.isInteger(maxBatch) || maxBatch < 1 || maxBatch > MAX_BATCH_ORDERS) {
      return reject('bad_bounds');
    }
    if (!positive(bounds.maxGrossNotional)) return reject('bad_bounds');
    const { venue } = bounds;
    if (venue !== undefined && (typeof venue !== 'string' || venue.trim() === '')) {
      return reject('bad_bounds');
    }
    const sideRequired = venue !== undefined && isKalshi(venue);
    if (!Array.isArray(raw)) return reject('not_array');
    if (raw.length === 0) return reject('empty');
    if (raw.length > maxBatch) return reject('too_many');

    const cap = toScaledDecimal(bounds.maxGrossNotional);
    const ids = new Set<string>();
    let gross: ScaledDecimal = { units: 0n, scale: 0 };
    for (let i = 0; i < raw.length; i += 1) {
      // Sparse holes and non-object entries are malformed, not skipped.
      const order: unknown = Object.hasOwn(raw, i) ? raw[i] : undefined;
      if (order === null || typeof order !== 'object' || Array.isArray(order)) {
        return reject('malformed_order', i);
      }
      const { id, side, size, price } = order as Record<string, unknown>;
      const key = typeof id === 'string' ? id.trim() : '';
      if (key === '') return reject('blank_id', i);
      if (ids.has(key)) return reject('duplicate_id', i);
      if (!positive(size)) return reject('bad_size', i);
      if (!positive(price)) return reject('bad_price', i);
      if (side === undefined ? sideRequired : side !== 'buy' && side !== 'sell') {
        return reject('bad_side', i);
      }
      ids.add(key);
      gross = addScaled(gross, openingCollateral({ side, size, price }, venue));
      // Exact comparison: no float rounding, and huge products cannot overflow.
      if (compareScaled(gross, cap) > 0) return reject('notional_exceeds_cap', i);
    }
    return { ok: true, ids: [...ids], grossNotional: scaledToNumber(gross) };
  } catch {
    // A throwing getter or proxy cannot be trusted; treat it as a malformed batch.
    return reject('malformed_order');
  }
}
